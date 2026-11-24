#!/usr/bin/env bash
# Reads the account's 5-hour / 7-day utilisation (the numbers Claude Code's /usage shows). Token never printed.
TOK=$(jq -r '.claudeAiOauth.accessToken' ~/.claude/.credentials.json)
curl -s -m 20 https://api.anthropic.com/api/oauth/usage -H "Authorization: Bearer $TOK" -H "anthropic-beta: oauth-2025-04-20" -H "Content-Type: application/json" \
 | jq -c --arg t "$(date -Is)" '{t:$t, five_hour:.five_hour, seven_day:.seven_day, seven_day_opus:.seven_day_opus, seven_day_sonnet:.seven_day_sonnet}'
