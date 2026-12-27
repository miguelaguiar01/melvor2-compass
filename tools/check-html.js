// Syntax-checks every <script> block in an HTML file. usage: node tools/check-html.js dashboard.html
const s=require("fs").readFileSync(process.argv[2],"utf8");const m=[...s.matchAll(/<script>([\s\S]*?)<\/script>/g)];
if(!m.length){console.log("no script found");process.exitCode=1}
m.forEach((x,i)=>{try{new Function(x[1]);console.log("script",i,"ok")}catch(e){console.log("script",i,e.message);process.exitCode=1}});
