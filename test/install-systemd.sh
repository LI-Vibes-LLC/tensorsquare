#!/usr/bin/env bash
# The installer with the real systemd: install, answer, restart by itself, a new version, going back, uninstall.
# For a throwaway machine with systemd and an everyday user (the workflow runs it on one of GitHub's). It installs under this user's home, and takes everything away at the end.
#   bash test/install-systemd.sh
set -uo pipefail
cd "$(dirname "$0")/.." && APP="$PWD"
[ ! -e "$HOME/.tensorsquare" ] || { echo "There is a TensorSquare here already. This is for a throwaway machine."; exit 1; }
U="$(id -un)"; ok=0; bad=0
check() { if [ "$2" = yes ]; then ok=$((ok + 1)); echo "PASS  $1"; else bad=$((bad + 1)); echo "FAIL  $1"; fi; }
yes_if() { if "$@" >/dev/null 2>&1; then echo yes; else echo no; fi; }
sudo loginctl enable-linger "$U"; export XDG_RUNTIME_DIR="/run/user/$(id -u)" PATH="$HOME/.local/bin:$PATH"
for _ in $(seq 20); do systemctl --user show-environment >/dev/null 2>&1 && break; sleep 1; done
check "this machine has services for this user" "$(yes_if systemctl --user show-environment)"
O=http://127.0.0.1:7777; J=(-H 'content-type: application/json' -H "origin: $O"); W="$(mktemp -d)"
post() { curl -sS -b "$W/jar" "${J[@]}" -d "$2" "$O/api/$1"; }
of() { node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{try{console.log(eval("("+process.argv[1]+")")(JSON.parse(s)))}catch(e){console.log("no: "+s.slice(0,200))}})' "$1"; }

bash install.sh > "$W/install.log" 2>&1; rc=$?; tail -12 "$W/install.log"
check "it installs" "$([ $rc = 0 ] && echo yes)"
check "the service runs, and is on for the next start" "$([ "$(systemctl --user is-active tensorsquare.service)/$(systemctl --user is-enabled tensorsquare.service)" = active/enabled ] && echo yes)"
check "the daily backup is planned" "$(yes_if systemctl --user is-active tensorsquare-backup.timer)"
check "the check-up is content" "$(yes_if tensorsquare doctor)"
curl -fsS -c "$W/jar" "${J[@]}" -d "{\"code\":\"$(tensorsquare pair --code-only)\",\"name\":\"Test\"}" $O/api/pair > /dev/null
post bank/settle '{"project":"everywhere","kind":"rule","subject":"Tests","statement":"Every fix comes with a test.","standing":null}' > /dev/null
settled() { curl -fsS -b "$W/jar" $O/api/bank | of '(j)=>j.facts.some((f)=>f.level==="settled"&&/Every fix/.test(f.statement))?"yes":"no"'; }
check "a browser signs in, and a rule is settled" "$(settled)"

P="$(systemctl --user show -p MainPID --value tensorsquare.service)"; kill -9 "$P"
for _ in $(seq 30); do curl -fsS $O/healthz > /dev/null 2>&1 && [ "$(systemctl --user show -p MainPID --value tensorsquare.service)" != "$P" ] && break; sleep 1; done
check "killed, it is back by itself, and nothing is lost" "$(settled)"
check "a backup by its own service" "$(systemctl --user start tensorsquare-backup.service && compgen -G "$HOME/.tensorsquare/data/backups/*.tsbk" > /dev/null && echo yes)"

cp -r "$APP" "$W/next"; rm -rf "$W/next/.git" "$W/next/node_modules"; sed -i 's/"version": "[^"]*"/"version": "9.9.9"/' "$W/next/package.json"
now() { curl -fsS -b "$W/jar" $O/api/updates | of '(j)=>j.version'; }
V="$(now)"; tensorsquare upgrade "$W/next" > "$W/up.log" 2>&1; tail -3 "$W/up.log"
check "a new version takes over, with the rule" "$([ "$(now)" = 9.9.9 ] && settled)"
post tests/make '{"title":"Two kettles"}' > /dev/null
S="$(curl -fsS -b "$W/jar" "$O/api/wayback?to=$V" | of '(j)=>j.seen')"
post updates/back "{\"version\":\"$V\",\"seen\":\"$S\"}" > /dev/null
for _ in $(seq 60); do [ "$(now 2>/dev/null)" = "$V" ] && break; sleep 1; done
check "the press in the app goes back, through its own service" "$([ "$(now)" = "$V" ] && settled)"
cp -r "$W/next" "$W/broken"; sed -i 's/9\.9\.9/9.9.10/' "$W/broken/package.json"; printf 'throw new Error("broken on purpose");\n' > "$W/broken/src/main.ts"
tensorsquare upgrade "$W/broken" > "$W/bad.log" 2>&1; tail -2 "$W/bad.log"
check "a version that does not start is not kept" "$([ "$(now)" = "$V" ] && settled)"

tensorsquare uninstall <<< uninstall > "$W/un.log" 2>&1; tail -3 "$W/un.log"
check "uninstalled: no service is left" "$([ ! -e "$HOME/.config/systemd/user/tensorsquare.service" ] && ! systemctl --user is-active --quiet tensorsquare.service && echo yes)"
check "and the data stays, because nobody said it should go" "$([ -s "$HOME/.tensorsquare/data/square.db" ] && echo yes)"
echo; echo "$ok passed, $bad failed"; [ "$bad" = 0 ]
