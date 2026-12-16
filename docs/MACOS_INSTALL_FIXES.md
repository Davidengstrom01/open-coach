# macOS-installation och Tailscale: fel, lösningar och patch

Datum: 2026-12-16  
Repo: https://github.com/Davidengstrom01/open-coach

## Resultat och omfattning

Installationen fungerar nu på den testade Mac-datorn med Apple Silicon, macOS inbyggda Bash 3.2 och Docker Desktop. Appen går att nå från iPhone via Tailscale och HTTPS. Användaren har bekräftat att allt fungerar.

Ändringarna finns redan i den lokala arbetskopian i följande filer, men har inte committats eller skickats till GitHub av oss:

- `scripts/install.sh`
- `README.md`
- `docs/INSTALL.md`

Det här dokumentet innehåller både orsakerna och den kompletta diffen för att föra över ändringarna till en annan arbetskopia. Ingen ändring av Dockerfile eller Compose-konfigurationen behövdes. Databasens interna port är fortfarande `5432`.

## 1. Installern avslutades direkt på macOS

### Symtom

Kommandot `./scripts/install.sh` kunde stanna direkt efter `1/5 Checking requirements` utan ett användbart felmeddelande.

### Orsak

Installern körde:

```bash
. /etc/os-release 2>/dev/null || true
```

Filen finns på många Linux-system, men saknas på macOS. På den testade datorns Bash 3.2 avslutades skalet trots `|| true`. Felutskriften doldes dessutom av omdirigeringen till `/dev/null`. Detta reproducerades separat med exitkod 1.

### Införd lösning

- Identifiera operativsystem med `uname -s`.
- Sätt `OS_ID=macos` och `PRETTY_NAME=macOS` för Darwin.
- Läs `/etc/os-release` enbart på Linux och bara om filen är läsbar.
- Behåll Linux-distributionernas installationsförslag.
- Ge macOS-anpassade instruktioner för Docker Desktop och saknade verktyg.
- Vid misslyckad Docker-anslutning på macOS: be användaren öppna Docker Desktop och vänta på motorn, i stället för att föreslå Linux-kommandot `usermod`.

## 2. Bygget lyckades men databasen kunde inte starta

### Symtom

Installern skrev `build or start failed`. Den avgörande raden i loggen var:

```text
ports are not available: exposing port TCP 127.0.0.1:5432 ... bind: address already in use
```

Alla tre appbilder hade byggts. Felet uppstod när Docker skulle publicera databasporten på värddatorn.

### Orsak

Port `5432` var redan upptagen av en lokal lyssnare. Installerns ursprungliga kontroll använde Linux-verktyget `ss`, som saknades på Mac-datorn.

En första macOS-anpassning använde `lsof`, men den såg inte den befintliga lyssnaren. `lsof` kan missa processer som tillhör andra användare. `netstat -an -p tcp` visade däremot både `*.5432` för IPv4 och IPv6 i tillståndet `LISTEN`. Processens identitet fastställdes inte.

### Införd lösning

Funktionen `port_free()` kontrollerar nu:

1. På macOS: lyssnande TCP-portar med det inbyggda `netstat`.
2. På Linux: `ss`, eller `lsof` som reserv om `ss` saknas.
3. På alla plattformar: publicerade portar från `docker ps`, eftersom de inte alltid syns i värddatorns verktyg.

När en port är upptagen väljer `free_port()` nästa tillgängliga port. I den fungerande installationen blev resultatet:

| Användning | Värddatorns port | Port i containern |
|---|---:|---:|
| PostgreSQL | 5433 | 5432 |
| Lokal HTTP | 8090 | 80 |
| Compose HTTPS-mappning | 8453 | 443 |
| Tailscale Serve HTTPS | 8443 | Proxy till lokal HTTP på 8090 |

`DB_HOST_PORT=5433` är en lokal inställning i `.env`, inte en ny hårdkodad standard. `DATABASE_URL` fortsätter att använda Compose-tjänsten `db:5432`. Den befintliga tjänsten på värddatorns port `5432` stoppades inte.

## 3. En delvis startad installation behöll den upptagna porten

### Orsak

Den gamla logiken räknade alla körande containrar i projektet:

```bash
running=$(docker compose ps -q 2>/dev/null | wc -l)
```

Om exempelvis Garmin-containern hade startat men databasen misslyckats, räknades projektet som körande. Då behölls databasens upptagna port från `.env`, trots att projektets databas inte ägde den.

### Införd lösning

`pick()` tar nu även emot tjänstnamn och containerport:

```bash
pick HTTP_PORT 8090 web 80
pick HTTPS_PORT 8453 web 443
pick DB_HOST_PORT 5432 db 5432
```

En sparad port behålls om den antingen:

- publiceras av rätt tjänst enligt `docker compose port <service> <container-port>`, eller
- faktiskt är ledig.

Annars väljs en ledig port från standardvärdet och uppåt. Detta gör både återkörning av en fungerande installation och återhämtning från en delvis misslyckad installation möjlig.

## 4. Installern hittade inte Tailscale-appen på Mac

### Symtom

Installern skrev bara ut `http://127.0.0.1:8090`. Adressen fungerade på Mac-datorn men inte på telefonen. `127.0.0.1` hänvisar till enheten där webbläsaren körs; på telefonen betyder det telefonen själv.

### Orsak

Tailscale var installerat och anslutet på både Mac och iPhone. Däremot saknades kommandot `tailscale` i terminalens `PATH`. Kontrollen `command -v tailscale` missade därför den fungerande Mac-appen.

### Införd lösning

Installern använder nu `TAILSCALE_BIN`:

1. Sök efter `tailscale` i `PATH`.
2. Om det saknas på macOS, kontrollera den körbara filen:
   `/Applications/Tailscale.app/Contents/MacOS/Tailscale`.
3. Använd den hittade sökvägen, korrekt citerad, för både `status --json` och `serve`.
4. Använd samma sökväg i det manuella kommandot som skrivs ut vid fel.

Inga globala alias, symlänkar eller ändringar av användarens shellprofil behövs.

## 5. Tailscale Serve behövde aktiveras en gång

Detta var ett separat kontosteg, efter att installern kunde hitta Tailscale.

Första anropet till `serve` svarade:

```text
Serve is not enabled on your tailnet.
To enable, visit:
https://login.tailscale.com/f/serve?node=<node-id>
```

Användaren öppnade länken och godkände aktiveringen. Därefter kunde Serve starta och visa den privata HTTPS-adressen.

För manuell kontroll på macOS:

```bash
TAILSCALE_CLI="/Applications/Tailscale.app/Contents/MacOS/Tailscale"
"$TAILSCALE_CLI" status
"$TAILSCALE_CLI" serve --bg --https=8443 http://127.0.0.1:8090
"$TAILSCALE_CLI" serve status
```

Om CLI finns i `PATH` kan `TAILSCALE_CLI` i stället sättas till `tailscale`. Anpassa HTTP-porten om installern valt en annan port.

Använd den aktiveringslänk CLI faktiskt skriver ut; ett node-id ska inte hårdkodas i repot.

Efter aktiveringen kördes:

```bash
./scripts/install.sh --yes
```

Installern satte då bland annat följande inställningar i `.env` och återskapade containrar vid behov:

```dotenv
APP_DOMAIN=:80
BIND_ADDRESS=127.0.0.1
HTTP_PORT=8090
APP_URL=https://<macens-namn>.<tailnet>.ts.net:8443
COOKIE_SECURE=true
DB_HOST_PORT=5433
```

Värdena ovan är exempel på slutläget. Hostnamn och portar ska bestämmas för respektive installation. Compose-porten `HTTPS_PORT` och Tailscale-porten är olika inställningar: flaggan `--https-port` styr installerns Tailscale-port, med standardvärdet `8443`.

Telefonen behöver Tailscale aktiverat och åtkomst till samma tailnet. På iPhone öppnas appen i Safari, läggs till på hemskärmen och paras enligt installationsguiden. En ny parningskod kan skapas med:

```bash
docker compose exec api node dist/cli.js pair
```

## 6. Dokumentationsändringar och begränsningar

`README.md` anger nu Linux med Docker eller macOS med Docker Desktop som möjliga installationsmiljöer.

`docs/INSTALL.md` beskriver Mac-kraven, portkontrollen med `netstat` och att det befintliga end-to-end-testet `scripts/test-install.sh` fortfarande är Linux-specifikt.

Automatisk Ollama-installation är fortfarande Linux-specifik eftersom den använder systemd och Linux Docker-brygga. På macOS ger den nu ett tydligt fel i stället för att försöka skapa en systemd-tjänst. Den nuvarande spärren gäller både `--with-ollama` och ett befintligt `OLLAMA_URL` i `.env`. Full macOS-hantering av Ollama ingår inte i denna fix.

## 7. Verifiering som genomfördes

- Reproducerade felet när macOS Bash 3.2 försökte läsa en saknad `/etc/os-release`.
- `bash -n scripts/install.sh` passerade.
- `git diff --check` passerade.
- Nio isolerade regressionskontroller efter portfixen passerade, med mockade Docker- och nätverksanrop:
  - macOS upptäcker lyssnare som `lsof` inte ser.
  - Både värddatorns och andra Docker-containrars upptagna portar hoppas över.
  - Appens URL får den valda HTTP-porten.
  - Nyskapad `.env` har rättigheten `600`.
  - Återkörning behåller projektets egna publicerade portar och befintliga hemligheter.
  - Delvis startat projekt behåller inte en upptagen databasport.
  - Delvis startat projekt behåller webbportar som webbtjänsten faktiskt äger.
  - Sparade lediga portar behålls även utan en körande databascontainer.
  - Linux-grenen med `ss` väljer fortfarande lediga portar.
- Verklig installation med Docker Desktop på Apple Silicon slutfördes.
- Alla fyra containrar körde och PostgreSQL rapporterade healthy.
- Återkörning efter Tailscale-aktivering slutfördes och skrev ut en HTTPS-parningslänk.
- `tailscale serve status` visade HTTPS-proxy på `8443` till `127.0.0.1:8090`.
- Ett riktigt `curl -fsS --max-time 20 https://<värd>:8443/api/health` lyckades med normal certifikatkontroll och svarade:

```json
{"ok":true,"version":"0.0.0"}
```

- Användaren bekräftade därefter att allt fungerar på telefonen.

De isolerade regressionstesterna kördes i temporära kataloger och finns inte sparade som nya testfiler i repot. Ett verkligt fullständigt Linux-test kördes inte under arbetet. Ollama och publik domäninstallation verifierades inte.

## 8. Föra in ändringarna i repot

I den här arbetskopian är kodändringarna redan gjorda. Granska dem och detta dokument:

```bash
git diff -- README.md docs/INSTALL.md scripts/install.sh
bash -n scripts/install.sh
git diff --check
```

För en annan, oförändrad arbetskopia: kopiera innehållet i diffblocket nedan till exempelvis `/tmp/open-coach-macos.patch` och kör från repots rot:

```bash
git apply --check /tmp/open-coach-macos.patch
git apply /tmp/open-coach-macos.patch
```

Applicera inte patchen igen på den redan ändrade arbetskopian. Patchen innehåller de tre produktfilerna; detta dokument ingår inte i själva diffen.

När ändringarna är granskade kan de committas enligt repots vanliga rutin. Ingen `.env`, databasvolym, parningskod eller personlig Tailscale-adress behövs i committen.

### Rekommenderad uppföljning som ännu inte är implementerad

- Spara regressionsfallen för portval som bestående automatiska tester.
- Gör Serve-aktiveringen tydligare i installern: visa aktiveringslänken och ett tydligt vänteläge. Det nuvarande anropet omdirigerar utdata till `/dev/null`, vilket kan dölja länken medan CLI väntar på aktivering.
- Skilj på en fungerande lokal hälsokontroll och en verifierad HTTPS-adress via Tailscale innan telefonparningen presenteras som klar.
- Kontrollera Tailscales anslutningsstatus uttryckligen och överväg strukturerad läsning av `Self.DNSName` i stället för första matchningen med `grep`.
- Lägg till macOS- och Linux-körningar i CI när lämplig testmiljö finns.

## 9. Komplett patch för de införda ändringarna

```diff
diff --git a/README.md b/README.md
index d634316..f69e481 100644
--- a/README.md
+++ b/README.md
@@ -46,7 +46,7 @@ Dashboards above the chat show your progress.
 
 ## Quick start
 
-On a Linux machine with Docker:
+On Linux with Docker, or macOS with Docker Desktop installed and running:
 
 ```sh
 git clone https://github.com/Davidengstrom01/open-coach.git && cd open-coach
diff --git a/docs/INSTALL.md b/docs/INSTALL.md
index a79df82..52c33aa 100644
--- a/docs/INSTALL.md
+++ b/docs/INSTALL.md
@@ -1,7 +1,8 @@
 # Installing open-coach
 
-open-coach runs on your own Linux server (home server, Raspberry Pi 5, NAS or VPS) and pairs with
-one phone. Each install is fully separate: one server, one person, one phone.
+open-coach runs on your own Linux server (home server, Raspberry Pi 5, NAS or VPS) or Mac with
+Docker Desktop, and pairs with one phone. Each install is fully separate: one server, one person,
+one phone.
 
 - [1. Install](#1-install)
 - [2. Reach it from your phone](#2-reach-it-from-your-phone)
@@ -15,8 +16,12 @@ one phone. Each install is fully separate: one server, one person, one phone.
 
 ## 1. Install
 
-You need Linux with git, curl, openssl and Docker with Docker Compose. The installer tells you how to
-install anything that's missing (apt, dnf or pacman).
+You need git, curl, openssl and Docker with Docker Compose.
+
+- **Linux:** the installer tells you how to install missing tools with apt, dnf or pacman.
+- **macOS:** install [Docker Desktop for Mac](https://docs.docker.com/desktop/setup/install/mac-install/),
+  open it and wait until the Docker engine is running. The installer uses macOS's built-in `netstat`
+  to find available ports. Automatic Ollama setup (`--with-ollama`) currently requires Linux.
 
 ```sh
 git clone https://github.com/Davidengstrom01/open-coach.git && cd open-coach
@@ -42,7 +47,7 @@ Run it again any time: it keeps your settings, secrets and data.
 | `--http-port <n>` / `--https-port <n>` | Choose the ports instead of picking free ones |
 | `--yes` | Don't ask questions; use the defaults |
 
-To check the installer itself, `./scripts/test-install.sh` installs a throwaway copy on free ports,
+On Linux, `./scripts/test-install.sh` checks the installer using a throwaway copy on free ports,
 runs 16 checks and removes it again. Your running app isn't touched.
 
 ## 2. Reach it from your phone
diff --git a/scripts/install.sh b/scripts/install.sh
index 3951af8..2083f03 100755
--- a/scripts/install.sh
+++ b/scripts/install.sh
@@ -42,10 +42,23 @@ ask() { # ask "question" default -> answer
 
 # ---------- 1. Requirements ----------
 bold "1/5 Checking requirements"
-. /etc/os-release 2>/dev/null || true
-OS_ID=${ID:-unknown}
+OS_ID=unknown
+case "$(uname -s)" in
+  Darwin) OS_ID=macos; PRETTY_NAME=macOS ;;
+  Linux)
+    if [ -r /etc/os-release ]; then . /etc/os-release; fi
+    OS_ID=${ID:-linux}
+    ;;
+esac
 hint() {
   case "$OS_ID" in
+    macos)
+      case "$1" in
+        docker|docker-compose) echo "install and open Docker Desktop for Mac (https://docs.docker.com/desktop/setup/install/mac-install/)" ;;
+        netstat) echo "add /usr/sbin to PATH (macOS includes netstat)" ;;
+        *) echo "brew install $1" ;;
+      esac
+      ;;
     ubuntu|debian|raspbian|pop|linuxmint) echo "sudo apt install $1" ;;
     fedora|rhel|centos|rocky|almalinux) echo "sudo dnf install $1" ;;
     arch|manjaro|endeavouros|omarchy) echo "sudo pacman -S $1" ;;
@@ -62,9 +75,19 @@ need git git
 need openssl openssl
 need curl curl
 need docker docker
+if [ "$OS_ID" = macos ]; then
+  need netstat netstat
+elif ! command -v ss >/dev/null 2>&1; then
+  need lsof lsof
+fi
 [ "$missing" = 0 ] || die "install the missing tools above, then run this again."
 docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is missing -> $(hint docker-compose)"
-docker info >/dev/null 2>&1 || die "can't talk to Docker. Is it running, and is your user in the docker group? (sudo usermod -aG docker \$USER, then log in again)"
+if ! docker info >/dev/null 2>&1; then
+  if [ "$OS_ID" = macos ]; then
+    die "can't talk to Docker. Open Docker Desktop, wait until the engine is running, then run this again."
+  fi
+  die "can't talk to Docker. Is it running, and is your user in the docker group? (sudo usermod -aG docker \$USER, then log in again)"
+fi
 info "OK on ${PRETTY_NAME:-$OS_ID}"
 
 # ---------- helpers for .env ----------
@@ -75,9 +98,16 @@ set_env() { # set_env KEY VALUE (adds or replaces)
   awk -v k="$1" -v v="$2" 'BEGIN{d=0} index($0, k"=")==1 {print k"="v; d=1; next} {print} END{if(!d) print k"="v}' "$ENV" >"$tmp"
   cat "$tmp" >"$ENV"; rm -f "$tmp"
 }
-port_free() { # free if nothing listens on it and no Docker container publishes it (Docker may not show in ss)
-  ! ss -ltn 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]$1\$" &&
-    ! docker ps --format '{{.Ports}}' 2>/dev/null | tr ',' '\n' | grep -Eq "[:.]$1->"
+port_free() { # check host listeners and published Docker ports (Docker may not show in host tools)
+  if [ "$OS_ID" = macos ]; then
+    # lsof can miss listeners belonging to other users, such as a local Postgres service.
+    netstat -an -p tcp 2>/dev/null | awk '$NF == "LISTEN" {print $4}' | grep -Eq "[:.]$1\$" && return 1
+  elif command -v ss >/dev/null 2>&1; then
+    ss -ltn 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]$1\$" && return 1
+  else
+    lsof -nP -iTCP:"$1" -sTCP:LISTEN -t >/dev/null 2>&1 && return 1
+  fi
+  ! docker ps --format '{{.Ports}}' 2>/dev/null | tr ',' '\n' | grep -Eq "[:.]$1->"
 }
 free_port() { # free_port start
   local p=$1
@@ -103,20 +133,25 @@ fi
 [ -n "$(get_env GARMIN_BRIDGE_SECRET)" ] || set_env GARMIN_BRIDGE_SECRET "$(openssl rand -hex 32)"
 
 # Ports: keep what .env has if still ours, otherwise find free ones.
-running=$(docker compose ps -q 2>/dev/null | wc -l)
-pick() { # pick KEY default
+pick() { # pick KEY default service container-port
   local cur; cur=$(get_env "$1")
-  if [ -n "$cur" ] && { [ "$running" -gt 0 ] || port_free "$cur"; }; then echo "$cur"; else free_port "$2"; fi
+  if [ -n "$cur" ] && {
+    docker compose port "$3" "$4" 2>/dev/null | grep -Eq ":$cur\$" || port_free "$cur"
+  }; then echo "$cur"; else free_port "$2"; fi
 }
-HTTP_PORT=${HTTP_PORT:-$(pick HTTP_PORT 8090)}
+HTTP_PORT=${HTTP_PORT:-$(pick HTTP_PORT 8090 web 80)}
 set_env HTTP_PORT "$HTTP_PORT"
-set_env HTTPS_PORT "$(pick HTTPS_PORT 8453)"
-set_env DB_HOST_PORT "$(pick DB_HOST_PORT 5432)"
+set_env HTTPS_PORT "$(pick HTTPS_PORT 8453 web 443)"
+set_env DB_HOST_PORT "$(pick DB_HOST_PORT 5432 db 5432)"
 
 # How the phone reaches the server.
+TAILSCALE_BIN=$(command -v tailscale || true)
+if [ -z "$TAILSCALE_BIN" ] && [ "$OS_ID" = macos ] && [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]; then
+  TAILSCALE_BIN=/Applications/Tailscale.app/Contents/MacOS/Tailscale
+fi
 TS_NAME=""
-if [ -z "$DOMAIN" ] && [ "$USE_TS" != no ] && command -v tailscale >/dev/null 2>&1; then
-  TS_NAME=$(tailscale status --json 2>/dev/null | grep -m1 -o '"DNSName": *"[^"]*"' | sed 's/.*"\([^"]*\)"$/\1/; s/\.$//' || true)
+if [ -z "$DOMAIN" ] && [ "$USE_TS" != no ] && [ -n "$TAILSCALE_BIN" ]; then
+  TS_NAME=$("$TAILSCALE_BIN" status --json 2>/dev/null | grep -m1 -o '"DNSName": *"[^"]*"' | sed 's/.*"\([^"]*\)"$/\1/; s/\.$//' || true)
 fi
 
 if [ -n "$DOMAIN" ]; then
@@ -147,6 +182,7 @@ fi
 # It listens only on Docker's bridge address, so the app can reach it but the LAN can't.
 OLLAMA_BIND=172.17.0.1:11434
 if [ "$OLLAMA" = 1 ] || [ -n "$(get_env OLLAMA_URL)" ]; then
+  [ "$OS_ID" != macos ] || die "automatic Ollama setup requires Linux. Run the standard install without --with-ollama or OLLAMA_URL in .env, then configure Ollama for macOS separately."
   OLLAMA=1
   OLLAMA_BIN=$(mise which ollama 2>/dev/null || command -v ollama || true)
   [ -n "$OLLAMA_BIN" ] || die "Ollama isn't installed. Install it (mise use -g ollama, or https://ollama.com/download), then run this again."
@@ -214,11 +250,11 @@ fi
 info "app is up"
 
 if [ "$MODE" = tailscale ]; then
-  if tailscale serve --bg --https="$TS_PORT" "http://127.0.0.1:$HTTP_PORT" >/dev/null 2>&1; then
+  if "$TAILSCALE_BIN" serve --bg --https="$TS_PORT" "http://127.0.0.1:$HTTP_PORT" >/dev/null 2>&1; then
     info "tailscale serve: https://$TS_NAME:$TS_PORT -> 127.0.0.1:$HTTP_PORT"
   else
     info "couldn't run tailscale serve as $USER. Run this once, then you're set:"
-    info "  sudo tailscale serve --bg --https=$TS_PORT http://127.0.0.1:$HTTP_PORT"
+    info "  sudo \"$TAILSCALE_BIN\" serve --bg --https=$TS_PORT http://127.0.0.1:$HTTP_PORT"
     info "(Also check HTTPS certificates are on: Tailscale admin console -> DNS.)"
   fi
 fi
```

## Referenser

- [Docker Desktop för Mac](https://docs.docker.com/desktop/setup/install/mac-install/)
- [Tailscale CLI](https://tailscale.com/docs/reference/tailscale-cli)
- [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve)
