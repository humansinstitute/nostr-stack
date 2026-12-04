// Disposable runtime for browser Apply tests. Production routes, persisted settings
// and a real dedicated socket; no DB operations or real host daemon are needed.
import {Hono} from 'hono';
import {installationRouter} from '../../src/routes/installation';
import {config} from '../../src/config';
import {buildNstackConsoleHtml,consoleAsset} from '../../src/nstack-console';
import {startFipsIngress} from '../../src/fips-ingress';
const app=new Hono();app.route('/api/v4/installation',installationRouter);
app.get('/health',c=>c.json({status:'ok',service_npub:config.service.npub,installation:{mode:'core'}}));
app.get('/api/v5/workspaces',c=>c.json({workspaces:[]}));
app.get('/ui',c=>c.html(buildNstackConsoleHtml(new URL(c.req.url).origin)));
app.get('/ui/assets/:name',c=>{const a=consoleAsset(c.req.param('name'));return a?new Response(a):new Response(null,{status:404});});
const ingress=startFipsIngress(app.fetch);
Bun.serve({hostname:'0.0.0.0',port:3100,fetch:app.fetch});
console.log('READY '+ingress.status);
