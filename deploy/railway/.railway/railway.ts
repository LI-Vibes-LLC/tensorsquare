// TensorSquare on Railway, as Railway's Infrastructure as Code (docs.railway.com/infrastructure-as-code, read 22 Nov
// 2026): one service from this repository's Dockerfile, one volume at /data, the health path, one replica. The same
// settings as the template (../README.md, the record). Railway doesn't read this file at deploy: its CLI applies it.
//
//   How it is applied (railway init first, on a new, empty project): ../README.md, "Create the project".
//
// The service's source (your own branch, such as `deploy` in your own fork, set to a release commit of this
// repository's `stable`, never `stable` itself: ../README.md, Which release runs) and its
// public domain are set in Railway's dashboard: the file names neither.
import { defineRailway, project, service, volume } from 'railway/iac';

export default defineRailway(() => {
  const data = volume('tensorsquare-data');
  const square = service('TensorSquare', {
    // The Square's own check: the server, its worker and its Bank each alive (docs/container.md, Health). The first
    // start makes keys and databases, well inside Railway's default 300 s.
    healthcheck: '/healthz',
    healthcheckTimeout: 300,
    // A volume can't be used with more than one replica; a Square is one instance anyway.
    replicas: 1,
    // SIGTERM to SIGKILL: Railway's default is 0 s. The supervisor stops the worker and the Bank, then the Square, within
    // 10 s each: 40 s covers it (a4-3).
    deploy: { drainingSeconds: 40 },
    volumeMounts: { '/data': data },
    env: {
      // Railway's own variable syntax, resolved at deploy: the service's public domain (generate one first).
      TS_PUBLIC_URL: 'https://${{RAILWAY_PUBLIC_DOMAIN}}',
      // Railway's edge sets X-Real-IP to the visitor's address (its public networking reference).
      TS_CLIENT_IP_HEADER: 'x-real-ip',
    },
  });
  return project('TensorSquare', { resources: [square, data] });
});
