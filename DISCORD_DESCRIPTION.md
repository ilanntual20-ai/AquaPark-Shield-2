# Shield by Technified

Shield is a real-time moderation API designed to protect Roblox games and their players. With millions of minors playing Roblox every day, keeping them safe from bad actors is more important than ever.

## What We Do

Shield maintains a curated database of players flagged for inappropriate behavior, including involvement in NSFW content and condo games. When someone joins your game, Shield instantly checks them against this database, allowing you to keep problematic users out of your community before they can interact with your players.

## Features

- Real-time player verification against our flagged database
- Automatic group scanning to detect suspicious affiliations
- Simple API integration with just a few lines of Lua
- Continuous updates as new threats are identified
- Built by developers, for developers

## Why Safety Matters

Roblox is home to millions of young players who deserve a safe gaming environment. Shield gives developers the tools to proactively keep bad actors and suspicious users away from their communities - ensuring minors never come into contact with individuals who could put them at risk.

## Our Mission

To make Roblox a safer place, one game at a time.

---

# Short Version

Shield is a moderation API that helps Roblox developers keep flagged users away from their games — protecting minors from bad actors in real-time.

---

# Announcement

**Shield is now public!**

We're excited to announce that Shield is officially available for all Roblox developers. Protect your game and community from flagged users with our real-time moderation API.

Request your free API key at **shield.technified.xyz** and start keeping bad actors out of your game today.

---

# Lua Script Template

```lua
-- Shield by Technified
-- Replace YOUR_API_KEY_HERE with your actual API key

local HttpService = game:GetService("HttpService")
local Players = game:GetService("Players")

local API_KEY = "YOUR_API_KEY_HERE"
local SHIELD_URL = "https://shield.technified.xyz/api/check"

local function checkPlayer(player)
	local success, result = pcall(function()
		local response = HttpService:RequestAsync({
			Url = SHIELD_URL,
			Method = "POST",
			Headers = {
				["Content-Type"] = "application/json",
				["X-API-Key"] = API_KEY
			},
			Body = HttpService:JSONEncode({
				robloxId = tostring(player.UserId)
			})
		})
		return HttpService:JSONDecode(response.Body)
	end)

	if success and result.flagged then
		player:Kick([[

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

                    SHIELD

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

You have been permanently banned from this game.

Reason: NSFW / Condo Activity

This action was taken automatically by Shield
to protect this community.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
]])
	end
end

Players.PlayerAdded:Connect(checkPlayer)

for _, player in ipairs(Players:GetPlayers()) do
	task.spawn(checkPlayer, player)
end
```
