#!/bin/sh
# The image's health check (A2): the Square's /healthz on loopback, by node:http (fetch refuses some ports). As in the
# entrypoint: the image's own executables, and no NODE_* setting from the host reaches node.
PATH=/usr/local/bin:/usr/bin:/bin
export PATH
for v in $(/usr/bin/env | /bin/sed -n 's/^\(NODE_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
/usr/bin/env | /bin/grep -q '^NODE_' && exit 1
exec /usr/local/bin/node -e "require('http').get({host:'127.0.0.1',port:process.env.PORT||process.env.TS_PORT||8080,path:'/healthz',timeout:4000},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1)).on('timeout',()=>process.exit(1))"
