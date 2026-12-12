# The systemd unit templates as a trial installs them (consult 2 T1), for deploy/install.sh and its test. A trial
# (TS_SRC with a unit prefix other than the live one) runs the candidate from its first start: in every template the
# live code root is replaced by the candidate's, and the units name each other by the trial's prefix. Nothing else
# changes, and a live install never renders.
#   render_unit <template> <candidate root> <prefix>    the unit as the trial installs it, on stdout
LIVE_SRC=/srv/tensorsquare/src
render_unit() {
  local tmpl=$1 root=$2 prefix=$3
  [ "$prefix" != tensorsquare ] || { echo "render_unit is for trials only, never the live prefix" >&2; return 64; }
  [[ "$prefix" =~ ^[a-z][a-z0-9-]{1,20}$ ]] || { echo "bad unit prefix" >&2; return 64; }
  [[ "$root" =~ ^/[A-Za-z0-9._/-]+$ ]] && [ "$root" != "$LIVE_SRC" ] || { echo "bad candidate root" >&2; return 64; }
  sed -e "s#$LIVE_SRC#$root#g" -e "s#tensorsquare\(-[a-z-]*\)\{0,1\}@#$prefix\1@#g" "$tmpl"
}
