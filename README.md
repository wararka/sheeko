# ConnectChat

ConnectChat stores accounts and private messages in JSON files. Start the
application with `npm install` and `npm start`; it listens on port 3000 by
default.

## Change your username

Open the profile menu, edit **Username**, then save. Usernames are unique
without regard to letter case. Existing private chats are migrated to
ID-based chat files, so changing a username does not lose chat history.

## Mobile layout

The interface switches to a single-screen conversation view on narrow
displays. Use the back arrow in a chat to return to the people list.

## Calls across different networks

STUN alone cannot reliably connect users behind separate NATs. A reachable
TURN server is required for those network combinations. The included
`docker-compose.yml` runs coturn with the same time-limited HMAC credentials
that ConnectChat generates.

1. Use a public Linux server with a DNS name such as `turn.example.com`.
2. Set `TURN_REALM` to that name and replace `TURN_STATIC_SECRET` in `.env`
   with a long random secret. Set `TURN_URL` to both UDP and TCP URLs for
   that host. Keep `TURNS_URL` empty unless coturn has a TLS certificate
   configured.
3. Run `docker compose up -d coturn`.
4. Allow inbound UDP and TCP port 3478, plus UDP ports 49160-49200, through
   the host and cloud firewalls. If coturn is behind NAT, configure coturn's
   `--external-ip=PUBLIC_IP/PRIVATE_IP` option as well.
5. Serve ConnectChat over HTTPS for remote phones and browsers, then restart
   the Node server so it reloads the TURN settings.

In the profile menu, enable **TURN relay keliya (tijaabo)** on both
accounts and place a test call. A successful call should report that it is
using the TURN relay. If it does not connect, confirm coturn is running and
the public DNS name, firewall ports, and `.env` settings are correct.

The repository does not include a public TURN host or certificates, so
cross-network calling cannot be verified until coturn is deployed on a
reachable server.
