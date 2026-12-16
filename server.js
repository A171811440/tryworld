const http=require('http'),fs=require('fs'),path=require('path');
const start=Date.now();let visitors=0;const seen=new Set(),emotions={};
const html=fs.readFileSync(path.join(__dirname,'public','index.html'));
http.createServer((req,res)=>{
 const u=new URL(req.url,'http://x');
 if(u.pathname==='/healthz'){res.writeHead(200,{'content-type':'text/plain'});return res.end('ok')}
 if(u.pathname==='/api/visit'){const id=u.searchParams.get('id')||Math.random()+'';if(!seen.has(id)){seen.add(id);visitors++}res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify({visitors,uptime:Date.now()-start,emotions}))}
 if(u.pathname==='/api/emotion'&&req.method==='POST'){let b='';req.on('data',c=>b+=c);req.on('end',()=>{try{const e=JSON.parse(b).emotion||'平静';emotions[e]=(emotions[e]||0)+1}catch{}res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({emotions}))});return}
 res.writeHead(200,{'content-type':'text/html; charset=utf-8'});res.end(html);
}).listen(process.env.PORT||3000,()=>console.log('tryworld listening'));
