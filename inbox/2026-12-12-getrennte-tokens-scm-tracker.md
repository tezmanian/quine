# Getrennte Tokens für SCM- und Tracker-Plugin

Beide GitHub-Plugins (`scm-github`, `tracker-github-issues`) deklarieren das Secret `GITHUB_TOKEN`. Ein eigenes Bot-Konto nur für Tickets (oder nur für Pull Requests) ist daher nicht ohne Änderung möglich. Vorschlag: je Plugin ein eigener Secret-Name als Alternative (z. B. `GITHUB_TRACKER_TOKEN`, Fallback `GITHUB_TOKEN`). Das berührt `packages/plugin-sdk` nicht, nur die Manifeste und Provider; bitte entscheiden, ob gewünscht.
