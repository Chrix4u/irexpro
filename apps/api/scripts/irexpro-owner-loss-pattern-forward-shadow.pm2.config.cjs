'use strict';
// Owner Pepperstone USD DEMO. Read-only, never sends or modifies an order.
// All pre-entry hypotheses are frozen before any future broker entry occurs.
module.exports={apps:[{
 name:'irexpro-owner-loss-pattern-forward-shadow',
 cwd:'/home/lightworld/webapps/irexpro-staging/apps/api',
 script:'scripts/watch-owner-demo-loss-pattern-shadow.cjs',
 args:['--watch'],
 interpreter:'/home/lightworld/runtime/node24/bin/node',
 exec_mode:'fork',instances:1,watch:false,autorestart:true,
 // Node 24 watcher RSS was observed above 140 MiB with the bounded journal/baseline loaded;
 // avoid a minute-by-minute PM2 recycle while retaining headroom above observed peaks.
 restart_delay:12000,max_memory_restart:'256M',
 min_uptime:'10s',max_restarts:8,
}]};
