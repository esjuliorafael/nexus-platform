# Private ticket fonts

The API uses the original variable TTF files for Cabinet Grotesk and Satoshi when rendering raffle ticket images. Keep the font files outside the repository and outside the public web roots.

On the API host, place the unmodified font files and the original Fontshare license notices in a private directory, then set `NEXUS_TICKET_FONTS_DIR` in the Compose environment to that directory. The default is `./private-ticket-fonts` relative to this Compose file. The API mounts that directory read-only at `/usr/local/share/fonts/nexus-ticket` and refreshes Fontconfig at startup. The fonts are not copied into or served by the API image.

For a Trojes deployment that uses a tenant-specific Compose file, keep that file and its environment references unchanged. Apply the ticket-font mount with `docker-compose.ticket-fonts.yml`:

```sh
docker compose -f docker-compose.yml -f docker-compose.ticket-fonts.yml pull trojes-api
docker compose -f docker-compose.yml -f docker-compose.ticket-fonts.yml up -d --no-deps trojes-api
```

Use the original `CabinetGrotesk-Variable.ttf` and `Satoshi-Variable.ttf` files from the downloaded Fontshare archives. Do not convert, subset, rename, expose, or commit the font files. Preserve each archive's `License/FFL.txt` with its font.

For local development outside Docker, install the original TTF files for the current operating-system user so the native image renderer can resolve the same font families. Restart the API process after installation.
