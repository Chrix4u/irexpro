# Runtime supervision cutover proposal

This proposal supplements the frozen hosted-runtime candidate #877. It does
not start or stop any processes. The renderer generates an inert review
document rather than a directly executable PM2 ecosystem.

| Service | Compiled launch | Internal port |
| --- | --- | --- |
| API | Node dist/main.js | 3010 |
| Web | Node standalone server.js | 3005 |
| Admin | Node standalone server.js | 3006 |
| AI | Python 3.11 -S -m uvicorn, relocated deps | 8011 |

Use the renderer against a staged, verified candidate directory. Compare
the proposed names, cwd, entrypoints and ports with the approved existing
service contract. Resolve private configuration placement and effective
environment precedence before any actual cutover; the renderer does not
read or transfer secrets and does not choose execution settings. It is
not safe to load the generated review document into PM2 directly.

Preconditions: authenticated main artifacts; independent release approval;
reviewed configuration and model compatibility; independently accepted
placement for observation/research workers; existing backup and prior
runtime recovery plan; shared maintenance lock and quiescence. Preserve
the source checkout until every dependent process is accounted for. Do not
use an unreviewed service restart as a test against real broker accounts.

After approved cutover, require exact running revision identity, API live
and ready, AI health, protected-route authorization, web/admin health and
proxy parity. Verify separately approved rollback and DEMO lifecycle
acceptance. The existing Champion and risk/trading settings are unchanged.
