'use strict';

/**
 * WebSocket broadcast server with full live-state sync.
 *
 * New clients connecting mid-scan get an immediate state:sync with:
 *   - Current SASS scan progress (phases done, current phase, finding count)
 *   - All currently running group scans
 *
 * Events broadcast to all connected admins:
 *   state:sync        – sent on auth to new client  { sass, scans }
 *   sass:scan_start   – full scan begun
 *   sass:phase_start  – phase started               { phaseNum, phase, totalPhases }
 *   sass:phase_done   – phase finished              { phaseNum, phase, result, durationMs }
 *   sass:finding      – new finding saved           { type, targetId, targetName, confidence }
 *   sass:scan_complete – full scan finished         { results }
 *   sass:scan_error   – scan failed                 { error, phaseNum, phase }
 *   scan:start        – group scan started          { scanId, groupId, groupName }
 *   scan:progress     – members fetched so far      { scanId, groupId, groupName, count }
 *   scan:complete     – group scan done             { scanId, groupId, groupName, total }
 *   scan:error        – group scan failed           { scanId, groupId, error }
 */

const { WebSocketServer } = require('ws');
const logger = require('./utils/logger');
const db     = require('./database');

let wss = null;
const admins = new Set(); // authenticated sockets only

// ─── Live State ───────────────────────────────────────────────────────────────
// Maintained so newly connecting clients get a full state:sync immediately.
const liveState = {
  sass: {
    running:        false,
    startedAt:      null,
    phaseNum:       0,
    phase:          null,
    totalPhases:    8,
    phasesComplete: [],   // [{ phase, phaseNum, result, durationMs }]
    findingCount:   0,
    error:          null,
  },
  scans: {},  // scanId → { scanId, groupId, groupName, count }
};

function _updateLiveState(type, data) {
  switch (type) {
    case 'sass:scan_start':
      liveState.sass = {
        running:        true,
        startedAt:      data.startedAt || new Date().toISOString(),
        phaseNum:       0,
        phase:          'Starting…',
        totalPhases:    data.totalPhases || 8,
        phasesComplete: [],
        findingCount:   0,
        error:          null,
      };
      break;

    case 'sass:phase_start':
      liveState.sass.phaseNum = data.phaseNum;
      liveState.sass.phase    = data.phase;
      break;

    case 'sass:phase_done':
      liveState.sass.phasesComplete.push({
        phase:      data.phase,
        phaseNum:   data.phaseNum,
        result:     data.result,
        durationMs: data.durationMs,
      });
      break;

    case 'sass:finding':
      liveState.sass.findingCount = (liveState.sass.findingCount || 0) + 1;
      break;

    case 'sass:scan_complete':
      liveState.sass.running  = false;
      liveState.sass.phase    = 'Complete';
      liveState.sass.error    = null;
      break;

    case 'sass:scan_error':
      liveState.sass.running  = false;
      liveState.sass.phase    = `Failed: ${data.error}`;
      liveState.sass.error    = data.error;
      break;

    case 'scan:start':
      liveState.scans[data.scanId] = {
        scanId:    data.scanId,
        groupId:   data.groupId,
        groupName: data.groupName,
        count:     0,
      };
      break;

    case 'scan:progress':
      if (liveState.scans[data.scanId]) {
        liveState.scans[data.scanId].count = data.count;
      }
      break;

    case 'scan:complete':
    case 'scan:error':
      delete liveState.scans[data.scanId];
      break;
  }
}

// ─── Auth ─────────────────────────────────────────────────────────────────────
async function _isValidAdminKey(key) {
  if (!key) return false;
  if (key === process.env.ADMIN_KEY) return true;
  try {
    const row = await db.getOne(
      'SELECT 1 FROM api_keys WHERE key_value = $1 AND is_admin = TRUE AND is_active = TRUE',
      [key]
    );
    return !!row;
  } catch { return false; }
}

function _send(socket, type, data = {}) {
  if (socket.readyState !== 1 /* OPEN */) return;
  socket.send(JSON.stringify({ type, data, ts: Date.now() }), (err) => {
    if (err) admins.delete(socket);
  });
}

// ─── Init ─────────────────────────────────────────────────────────────────────
function init(server) {
  wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (socket) => {
    let authed = false;

    const authTimeout = setTimeout(() => {
      if (!authed) socket.close(4001, 'Auth timeout');
    }, 8_000);

    socket.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw);
        if (!authed && msg.type === 'auth') {
          if (await _isValidAdminKey(msg.key)) {
            authed = true;
            clearTimeout(authTimeout);
            admins.add(socket);

            // Send auth confirmation + full current state in one go
            _send(socket, 'auth:ok');
            _send(socket, 'state:sync', {
              sass:  { ...liveState.sass, phasesComplete: [...liveState.sass.phasesComplete] },
              scans: Object.values(liveState.scans),
            });

            logger.debug(`[WS] Admin connected (${admins.size} total)`);
          } else {
            _send(socket, 'auth:fail');
            socket.close(4003, 'Unauthorized');
          }
        }
      } catch { /* ignore malformed messages */ }
    });

    socket.on('close', () => {
      clearTimeout(authTimeout);
      admins.delete(socket);
      logger.debug(`[WS] Client disconnected (${admins.size} remaining)`);
    });

    socket.on('error', () => admins.delete(socket));
  });

  logger.info('[WS] WebSocket server ready on /ws');
}

// ─── Broadcast ────────────────────────────────────────────────────────────────
/**
 * Broadcast an event to all authenticated admin clients
 * and update the internal live state for new clients joining later.
 */
function broadcast(type, data = {}) {
  _updateLiveState(type, data);
  if (!wss || admins.size === 0) return;
  const msg = JSON.stringify({ type, data, ts: Date.now() });
  for (const socket of admins) {
    if (socket.readyState === 1 /* OPEN */) {
      socket.send(msg, (err) => { if (err) admins.delete(socket); });
    }
  }
}

module.exports = { init, broadcast };
