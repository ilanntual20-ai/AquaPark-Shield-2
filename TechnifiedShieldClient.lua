--[[
  TechnifiedShieldClient.lua
  ──────────────────────────
  Drop this file into ServerScriptService as a ModuleScript.
  Then require it from a plain Script and call .Start().

  Example (place a Script alongside this ModuleScript):

    local TechnifiedShield = require(script.Parent.TechnifiedShieldClient)
    TechnifiedShield.Start()

  Requirements:
    • HttpService must be enabled:
        Game Settings → Security → Allow HTTP Requests ✓
    • This module must be required from SERVER context (Script, not LocalScript).
    • Fill in API_URL and API_KEY below before deploying.
--]]

local HttpService  = game:GetService("HttpService")
local Players      = game:GetService("Players")
local RunService   = game:GetService("RunService")

local TechnifiedShield = {}

-- ─── Configuration ────────────────────────────────────────────────────────────
local CONFIG = {
    -- Your Technified Shield API URL (no trailing slash)
    API_URL     = "https://your-railway-url.up.railway.app",

    -- Game-developer API key (create one in the Technified Shield dashboard)
    API_KEY     = "ts_your_key_here",

    -- Message shown to kicked players. If the API returns a reason it is appended.
    KICK_MSG    = "You are not permitted to join this game.",

    -- Seconds to cache a check result per player (avoids re-querying on teleport)
    CACHE_TTL   = 300,

    -- HTTP request timeout in seconds
    TIMEOUT     = 8,

    -- Print debug info to the output window
    DEBUG       = false,
}

-- ─── Internal state ───────────────────────────────────────────────────────────
local _cache    = {}   -- [tostring(userId)] = { flagged, reason, expires }
local _checking = {}   -- guard against duplicate in-flight checks

-- ─── Logging ──────────────────────────────────────────────────────────────────
local PREFIX = "[TechnifiedShield]"

local function log(msg)
    print(PREFIX .. " " .. tostring(msg))
end

local function dbg(msg)
    if CONFIG.DEBUG then
        print(PREFIX .. " [debug] " .. tostring(msg))
    end
end

local function warn_(msg)
    warn(PREFIX .. " " .. tostring(msg))
end

-- ─── Cache helpers ────────────────────────────────────────────────────────────
local function getCached(userId)
    local key   = tostring(userId)
    local entry = _cache[key]
    if entry and os.time() < entry.expires then
        dbg("Cache hit for " .. userId)
        return entry
    end
    _cache[key] = nil
    return nil
end

local function setCache(userId, flagged, reason)
    _cache[tostring(userId)] = {
        flagged  = flagged,
        reason   = reason,
        expires  = os.time() + CONFIG.CACHE_TTL,
    }
end

-- ─── API request ──────────────────────────────────────────────────────────────
local function checkPlayer(userId)
    local cached = getCached(userId)
    if cached then
        return cached.flagged, cached.reason
    end

    local url = CONFIG.API_URL .. "/api/check/" .. tostring(userId)
    dbg("Requesting " .. url)

    local ok, response = pcall(function()
        return HttpService:RequestAsync({
            Url     = url,
            Method  = "GET",
            Headers = {
                ["X-API-Key"]    = CONFIG.API_KEY,
                ["Content-Type"] = "application/json",
                ["User-Agent"]   = "TechnifiedShield/1.0",
            },
        })
    end)

    if not ok then
        warn_("HTTP request failed: " .. tostring(response))
        return false, nil
    end

    if not response.Success then
        warn_("API returned " .. response.StatusCode .. ": " .. tostring(response.Body))
        return false, nil
    end

    local decodeOk, data = pcall(HttpService.JSONDecode, HttpService, response.Body)
    if not decodeOk then
        warn_("Failed to decode API response")
        return false, nil
    end

    local flagged = data.flagged == true
    local reason  = (type(data.reason) == "string" and data.reason ~= "") and data.reason or nil

    setCache(userId, flagged, reason)
    return flagged, reason
end

-- ─── Player handler ───────────────────────────────────────────────────────────
local function handlePlayer(player)
    if not RunService:IsServer() then return end

    local uid = tostring(player.UserId)
    if _checking[uid] then return end
    _checking[uid] = true

    task.delay(1.5, function()
        _checking[uid] = nil

        if not player or not player.Parent then return end

        local flagged, reason = checkPlayer(player.UserId)

        if flagged then
            local msg = CONFIG.KICK_MSG
            if reason then
                msg = "Removed: " .. reason
            end
            log("Kicking flagged player: " .. player.Name .. " (" .. uid .. ") — " .. tostring(reason))
            player:Kick(msg)
        else
            dbg("Cleared: " .. player.Name .. " (" .. uid .. ")")
        end
    end)
end

-- ─── Public API ───────────────────────────────────────────────────────────────

--- Start Technified Shield protection.
--- Call this once from a server Script.
function TechnifiedShield.Start()
    if RunService:IsClient() then
        error(PREFIX .. " Must be required from a SERVER Script, not a LocalScript!", 2)
    end

    if not HttpService.HttpEnabled then
        warn_(
            "HttpService.HttpEnabled is FALSE.\n"
            .. "Enable HTTP Requests in Game Settings → Security → Allow HTTP Requests."
        )
    end

    if CONFIG.API_URL == "https://your-railway-url.up.railway.app" or CONFIG.API_KEY == "ts_your_key_here" then
        warn_("API_URL or API_KEY is still set to the placeholder value! Update CONFIG in TechnifiedShieldClient.lua.")
    end

    Players.PlayerAdded:Connect(handlePlayer)

    for _, player in ipairs(Players:GetPlayers()) do
        task.spawn(handlePlayer, player)
    end

    log("Active — protecting " .. game.Name)
end

--- Manually check a userId. Returns (flagged: boolean, reason: string|nil).
function TechnifiedShield.Check(userId)
    return checkPlayer(userId)
end

--- Clear the local result cache.
function TechnifiedShield.ClearCache()
    _cache = {}
    dbg("Cache cleared")
end

--- Update config at runtime (e.g. live key rotation).
---@param overrides table
function TechnifiedShield.Configure(overrides)
    for k, v in pairs(overrides) do
        CONFIG[k] = v
    end
end

return TechnifiedShield
