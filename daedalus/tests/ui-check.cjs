// Browser regression tests: real wasm, deterministic evaluator fixture for network failures and races.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert=require('node:assert/strict');
const base = process.env.DAEDALUS_TEST_URL || 'http://127.0.0.1:8765';
const fakeNet=`(() => {
 let active=false;
 const wait=()=>new Promise(r=>setTimeout(r,15));
 window.DAEDALUS_NET={parseDaed:()=>({actions:140}),GpuNet:{create:async(net,maxBatch)=>({net,maxBatch,
 async forward(n,p,out){if(active)throw Error('Concurrent evaluator access'); if(n>16)throw Error('batch overflow');active=true; await wait(); for(let b=0;b<n;b++){for(let a=0;a<140;a++)out.logits[b*140+a]=a/140;out.values[b]=.2;out.margins[b]=1;out.sigmas[b]=2;}active=false;},
 async heads(){if(active)throw Error('Concurrent evaluator access');active=true;await wait();active=false;return {traversal:new Float32Array(162).fill(.1),walls:new Float32Array(162).fill(.1),margin:1};}
 })}};
})();`;
(async()=>{
 const browser=await chromium.launch({headless:true,args:['--no-sandbox']});
 const ctx=await browser.newContext({viewport:{width:1366,height:900}});
 const errors=[]; let downloads=0;
 await ctx.route('**/net-v3.js',r=>r.fulfill({contentType:'application/javascript',body:fakeNet}));
 await ctx.route('**/net-v3-gpu.js',r=>r.fulfill({contentType:'application/javascript',body:''}));
 await ctx.route('**/weights/*.daed',async r=>{downloads++; if(downloads===1)await r.fulfill({status:503,body:'not ready'});else await r.fulfill({body:Buffer.alloc(32),contentType:'application/octet-stream'});});
 const page=await ctx.newPage(); page.on('console',m=>{if(m.type()==='error')console.log('ERR',m.text())}); page.on('pageerror',e=>errors.push(e.message));
 await page.goto(base + '/#study');
 await page.waitForFunction(()=>state&&!busy);
 assert.deepEqual(await page.evaluate(()=>[kind(1),kind(2)]),['human','human']);
 assert.equal(await page.locator('#fullSims').inputValue(),'800');
 assert.equal(await page.evaluate(()=>roles.p2),null);
 await page.click('[data-section="play"]');
 assert.deepEqual(await page.evaluate(()=>[kind(1),kind(2)]),['human','ai']);
 await page.click('[data-section="study"]');
 assert.deepEqual(await page.evaluate(()=>[kind(1),kind(2)]),['human','human']);
 console.log('PASS Study defaults to Human vs Human and 800 simulations, independently of Play');
 await page.check('#analyse');
 await page.waitForFunction(()=>analysisState.phase==='error'&&!busy);
 assert.match(await page.locator('#analysis-message').textContent(),/503/);
 assert.equal(await page.locator('#analysis-retry').isVisible(),true);
 console.log('PASS visible weight download failure');
 await page.click('#analysis-retry');
 await page.waitForFunction(()=>freshSnap()&&!busy,{timeout:20000});
 assert.equal(downloads,2);
 console.log('PASS retry loads network and produces overlay without an AI move');
 await page.locator('.overlay-details > summary').click();
 await page.locator('#head-walk_mover').fill('40');
 await page.waitForFunction(()=>freshHeads(),{timeout:20000});
 console.log('PASS prediction heads and live search share evaluator safely');
 assert.equal(await page.locator('#btn-full').isVisible(),true);
 assert.equal(await page.locator('#btn-full').evaluate(e=>e.closest('details')),null);
 assert.ok(await page.evaluate(()=>snap.moves.every(m=>Number.isInteger(m.depth)&&m.depth>=0)));
 assert.ok(await page.locator('#board-analysis .move-visits').count()>0);
 assert.equal(await page.locator('#board-analysis .move-visits').first().textContent(),await page.evaluate(()=>snap.moves[0].visits.toLocaleString()));
 assert.match(await page.locator('#candidate-list tr[data-move] td:nth-child(3)').first().textContent(),/^\d+ ply$/);
 assert.ok(await page.evaluate(()=>[...document.querySelectorAll('#board-analysis *')].every(e=>getComputedStyle(e).pointerEvents==='none')));
 const colours = await page.evaluate(()=>{
   const best={i:1,value:.8};
   return [candidateColour(best,best),candidateColour({i:2,value:.75},best),candidateColour({i:3,value:.2},best)];
 });
 assert.equal(colours[0],'var(--accent)'); assert.notEqual(colours[1],colours[2]);
 await page.click('#tool-setup');
 await page.selectOption('#kind2','human');
 await page.click('#tool-analysis');
 await page.waitForFunction(()=>!busy&&freshSnap());
 const target=page.locator('#board .cell.target').first();
 const held=await target.elementHandle();
 const box=await target.boundingBox();
 await page.mouse.move(box.x+box.width/2,box.y+box.height/2); await page.mouse.down();
 await page.waitForTimeout(800);
 assert.equal(await held.evaluate(e=>e.isConnected),true,'live search preserves a held board target');
 await page.mouse.up();
 await page.waitForFunction(()=>game.cursor===1&&!busy&&freshSnap());
 // A wall's visit badge extends outside its narrow gap: it must still pass
 // clicks through to the wall underneath, including when the board is flipped.
 await page.click('#flip-board');
 // Read the label and its position together: the ranking may change between
 // separate browser calls, while the underlying wall target stays in place.
 const {wallId,wallBox}=await page.evaluate(()=>{
   const label=[...document.querySelectorAll('#board-analysis .move-visits')].find(e=>{
     const move=snap.moves.find(m=>m.i===+e.dataset.move);
     return move && /^[HV]/.test(move.label);
   });
   const r=label.getBoundingClientRect();
   return {wallId:+label.dataset.move,wallBox:{x:r.x,y:r.y,width:r.width,height:r.height}};
 });
 const wall=page.locator('#board .hit[data-move="'+wallId+'"]');
 const heldWall=await wall.elementHandle();
 await page.mouse.move(wallBox.x+wallBox.width/2,wallBox.y+wallBox.height/2); await page.mouse.down();
 await page.waitForTimeout(800); assert.equal(await heldWall.evaluate(e=>e.isConnected),true);
 await page.mouse.up(); await page.waitForFunction(()=>game.cursor===2&&!busy&&freshSnap());
 assert.equal(await page.evaluate(()=>game.moves.at(-1)),wallId,'wall badge plays the indicated orientation and slot');
 await page.click('#flip-board');
 const candidate=page.locator('#candidate-list .candidate-move').first();
 const heldCandidate=await candidate.elementHandle();
 const candidateBox=await candidate.boundingBox();
 await page.mouse.move(candidateBox.x+candidateBox.width/2,candidateBox.y+candidateBox.height/2); await page.mouse.down();
 await page.waitForTimeout(500); assert.equal(await heldCandidate.evaluate(e=>e.isConnected),true);
 await page.mouse.up(); await page.waitForFunction(()=>game.cursor===3&&!busy);
 console.log('PASS visit labels, explicit depth, quality colours, accessible full analysis, and held pawn/wall/candidate clicks during live updates');
 await page.evaluate(async()=>{await withBusy(async()=>{document.getElementById('kind2').value='human'; await gotoPly(0); await broadcast('play 0');game.moves.push(0);game.labels.push('U');game.names.push('e2');game.cursor=1; await refresh();});});
 await page.waitForFunction(()=>freshSnap()&&snap.plies===1&&!busy,{timeout:20000});
 console.log('PASS changing position during live search produces fresh results');
 await page.uncheck('#analyse');
 await page.waitForFunction(()=>!busy&&!roles.an);
 assert.equal(await page.evaluate(async()=> (await sup('status')).searching),false);
 console.log('PASS turning analysis off stops worker search');
 // Last user intent is honored when a toggle occurs during another operation.
 await page.evaluate(()=>{withBusy(()=>new Promise(resolve=>{window.releaseUiCheckBusy=resolve;}));});
 await page.check('#analyse');
 assert.match(await page.locator('#analysis-message').textContent(),/Waiting/);
 await page.evaluate(()=>{window.releaseUiCheckBusy(); delete window.releaseUiCheckBusy;});
 await page.waitForFunction(()=>freshSnap()&&!busy&&roles.an,{timeout:20000});
 console.log('PASS analysis activation queues while busy');
 await page.click('[data-section="puzzles"]');
 await page.locator('#puz-list tbody tr').first().click();
 await page.waitForFunction(()=>puz.live&&!busy);
 assert.equal(await page.locator('#analyse').isChecked(),false);
 assert.equal(await page.evaluate(async()=> (await sup('status')).searching),false);
 await page.click('#btn-puz-show');
 assert.match(await page.locator('#puz-verdict').textContent(),/answer/);
 await page.click('#btn-puz-retry');
 await page.waitForFunction(()=>puz.live&&!busy&&!puz.answered);
 assert.equal(await page.locator('#puz-verdict').isVisible(),false);
 console.log('PASS puzzle opening stops hints, reveal and retry work');
 await page.click('#open-load'); assert.equal(await page.locator('#load-dialog').isVisible(),true);
 await page.keyboard.press('Escape'); assert.equal(await page.locator('#load-dialog').isVisible(),false);
 console.log('PASS load dialog keyboard dismissal');
 await page.click('#open-load');
 await page.fill('#load-input','e2 e8 e3 e7'); await page.click('#btn-load');
 await page.waitForFunction(()=>game.moves.length===4&&!busy);
 assert.equal(await page.evaluate(()=>document.body.dataset.view),'study');
 assert.equal(await page.locator('#btn-full').isVisible(),true);
 await page.fill('#fullSims','2');
 const before = await page.evaluate(()=>JSON.stringify(state.history));
 await page.click('#btn-full');
 await page.waitForFunction(()=>full?.done&&!fullRunning&&!busy,null,{timeout:30000});
 assert.equal(await page.evaluate(async()=>JSON.stringify((await sup('state')).history)),before);
 assert.equal(await page.locator('#wingraph-card').isVisible(),true);
 console.log('PASS load game and full analysis restore the board with live analysis off');
 await page.click('#nav-first'); await page.waitForFunction(()=>game.cursor===0&&!busy);
 const savedBest = await page.evaluate(()=>full.bestName[0]);
 assert.equal(await page.locator('#best-move').textContent(),savedBest);
 assert.ok(await page.locator('#candidate-list tr[data-move]').count()>0);
 assert.ok(await page.locator('#board-analysis .move-visits').count()>0);
 assert.equal(await page.evaluate(()=>roles.an),null,'Review needs no live analysis engine');
 assert.equal(await page.locator('#analysis-label').textContent(),'Saved analysis');
 const missed = await page.evaluate(()=>full.best.findIndex((label,i)=>i<game.moves.length&&label&&label!==game.labels[i]));
 assert.ok(missed>=0,'fixture must contain a move different from the AI recommendation');
 await page.evaluate(async ply=>{await step(ply);},missed);
 const bestLabel=await page.evaluate(()=>full.best[game.cursor]);
 assert.equal(await page.locator('#board-analysis [data-ai-move]').getAttribute('data-ai-move'),bestLabel);
 assert.equal(await page.locator('#board-analysis [data-ai-move]').getAttribute('stroke'),'var(--accent)');
 await page.uncheck('#overlay');
 assert.equal(await page.locator('#board-analysis [data-ai-move]').count(),1,'AI recommendation remains visible without visit labels');
 await page.click('#flip-board');
 assert.equal(await page.locator('#board-analysis [data-ai-move]').getAttribute('data-ai-move'),bestLabel);
 await page.click('#flip-board');
 await page.check('#overlay');
 // A changed move keeps the saved search at the branching position but loses
 // searches beyond the branch, which would describe a different board.
 assert.equal(await page.evaluate(()=>{
   const moves=game.moves.slice(),cursor=game.cursor,at=state;
   game.moves[0]=moves[0]===0?2:0;
   game.cursor=1; state=full.shots[1];
   const result=savedAnalysisForBoard();
   game.moves=moves; game.cursor=cursor; state=at;
   return result;
 }),null);
 console.log('PASS saved AI recommendations and candidates during review, including flipped boards, hidden visits, and changed-game safety');
 await page.click('#nav-last'); await page.waitForFunction(()=>game.cursor===4&&!busy);
 console.log('PASS review navigation');
 await page.click('#tool-moves'); assert.equal(await page.locator('#history-card').isVisible(),true);
 const cursor=await page.evaluate(()=>game.cursor);
 await page.locator('#tool-moves').press('ArrowRight');
 assert.equal(await page.locator('#tool-setup').getAttribute('aria-selected'),'true');
 assert.equal(await page.evaluate(()=>game.cursor),cursor,'tool tab arrows do not navigate the game');
 await page.click('#tool-analysis');
 console.log('PASS workspace tabs and keyboard navigation');
 await page.check('#analyse'); await page.waitForFunction(()=>freshSnap()&&!busy);
 if(await page.locator('.overlay-details').getAttribute('open')!==null) await page.locator('.overlay-details > summary').click();
 for(const [width,height] of [[390,900],[768,900],[1024,900],[1366,900],[1920,900],[1024,768],[1366,768]]){
   await page.setViewportSize({width,height});
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`horizontal overflow at ${width}`);
   if(width>=768){
     assert.ok(await page.evaluate(()=>{const e=document.querySelector('.focus-sidebar');return e.scrollHeight<=e.clientHeight+1}),`sidebar scrolling at ${width}`);
     assert.ok(await page.evaluate(()=>{const e=document.querySelector('#pane-analysis');return e.scrollHeight<=e.clientHeight+1}),`analysis panel overflow at ${width} x ${height}`);
     assert.ok(await page.evaluate(()=>{const e=document.querySelector('.candidate-scroll');return e.scrollHeight<=e.clientHeight+1}),`candidate scrolling at ${width} x ${height}: ${JSON.stringify(await page.evaluate(()=>{const e=document.querySelector('.candidate-scroll'),a=document.querySelector('#analysis-card');return {height:e.clientHeight,scroll:e.scrollHeight,children:[...a.children].map(c=>({id:c.id,cls:c.className,h:c.getBoundingClientRect().height})),results:[...document.querySelector('.analysis-results').children].map(c=>({cls:c.className,h:c.getBoundingClientRect().height}))}}))}`);
     assert.ok(await page.evaluate(()=>{const e=document.querySelector('.board-area');return e.scrollHeight<=e.clientHeight+1}),`board scrolling at ${width}: ${JSON.stringify(await page.evaluate(()=>{const e=document.querySelector(".board-area");return {height:e.clientHeight,scroll:e.scrollHeight,children:[...e.children].map(c=>({id:c.id,cls:c.className.baseVal||c.className,h:c.getBoundingClientRect().height,display:getComputedStyle(c).display}))}}))}`);
   }
 }
 await page.click('[data-section="play"]');
 for(const [width,height] of [[1024,768],[1366,768],[1920,900]]){
   await page.setViewportSize({width,height});
   assert.ok(await page.evaluate(()=>document.querySelector('#btn-full').getBoundingClientRect().top<document.querySelector('.analysis-results').getBoundingClientRect().top),'Full-game action stays above live results in Play');
   assert.ok(await page.evaluate(()=>{const e=document.querySelector('.board-area');return e.scrollHeight<=e.clientHeight+1}),`Play board scrolling at ${width} x ${height}`);
   assert.ok(await page.evaluate(()=>{const e=document.querySelector('#pane-analysis');return e.scrollHeight<=e.clientHeight+1}),`Play analysis overflow at ${width} x ${height}`);
   assert.ok(await page.evaluate(()=>{const e=document.querySelector('.candidate-scroll');return e.scrollHeight<=e.clientHeight+1}),`Play candidate scrolling at ${width} x ${height}`);
 }
 console.log('PASS responsive layouts and no desktop board, sidebar, or candidate scrolling in Play and Study at heights 768 and 900');
 assert.deepEqual(errors,[]);console.log('PASS no uncaught browser errors');
 await browser.close();
})().catch(e=>{console.error(e);process.exit(1)});
