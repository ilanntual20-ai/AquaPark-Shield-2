-- Shield by Technified
-- Replace YOUR_API_KEY_HERE with your actual API key
-- Optional: Add your Discord webhook URL for notifications

local HttpService = game:GetService("HttpService")
local Players = game:GetService("Players")

-- Configuration
local API_KEY = "YOUR_API_KEY_HERE"
local SHIELD_URL = "https://shield.technified.xyz/api/check"
local WEBHOOK_URL = "" -- Leave empty to disable notifications
local DEBUG_MODE = false -- Set to true to enable debug logging

-- Debug function
local function debug(...)
	if DEBUG_MODE then
		print("[Shield Debug]", ...)
	end
end

-- Webhook notification
local function sendWebhook(player, reason)
	if WEBHOOK_URL == "" then return end
	debug("Sending webhook notification...")
	pcall(function()
		HttpService:RequestAsync({
			Url = WEBHOOK_URL,
			Method = "POST",
			Headers = { ["Content-Type"] = "application/json" },
			Body = HttpService:JSONEncode({
				embeds = {{
					title = "Player Kicked",
					color = 15158332,
					fields = {
						{ name = "Player", value = player.Name, inline = true },
						{ name = "User ID", value = tostring(player.UserId), inline = true },
						{ name = "Reason", value = reason or "NSFW / Condo Activity", inline = false }
					},
					timestamp = DateTime.now():ToIsoDate()
				}}
			})
		})
	end)
end

local function checkPlayer(player)
	debug("Checking player:", player.Name, "| UserId:", player.UserId)

	local success, result = pcall(function()
		debug("Sending request to Shield API...")

		local response = HttpService:RequestAsync({
			Url = SHIELD_URL .. "/" .. tostring(player.UserId),
			Method = "GET",
			Headers = {
				["X-API-Key"] = API_KEY
			}
		})

		debug("Response status:", response.StatusCode)
		debug("Response body:", response.Body)

		return HttpService:JSONDecode(response.Body)
	end)

	if not success then
		debug("ERROR: Request failed -", result)
		return
	end

	debug("Player flagged:", result.flagged and "YES" or "NO")

	if result.flagged then
		debug("Kicking player:", player.Name)
		sendWebhook(player, result.reason)

		player:Kick([[
[SHIELD]

You have been kicked from this game.

Reason: NSFW / Condo Activity

This action was taken automatically by Shield
to protect this community.
]])
	else
		debug("Player is clean:", player.Name)
	end
end

debug("Shield initialized")
debug("Debug mode: ENABLED")
debug("Webhook:", WEBHOOK_URL ~= "" and "ENABLED" or "DISABLED")

Players.PlayerAdded:Connect(checkPlayer)

for _, player in ipairs(Players:GetPlayers()) do
	task.spawn(checkPlayer, player)
end
