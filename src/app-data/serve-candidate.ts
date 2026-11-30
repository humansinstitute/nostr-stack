// Isolated candidate runner: deployment migrations are explicit and separate.
import { createApp } from '../server';
Bun.serve({port:Number(process.env.PORT??3100),fetch:createApp().fetch});
