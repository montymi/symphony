import {createServer} from "node:https";
const MAX_BODY=131072;
const send=(res,status,body)=>{res.writeHead(status,{"content-type":"application/json","cache-control":"no-store"});res.end(JSON.stringify(body));};
// The trusted controller owns the TLS configuration and provider functions.
// No raw URL, arbitrary HTTP headers, shell commands or credentials are accepted.
export function brokerHandler({store,readFile,infer}){
  return async(req,res)=>{
    try{
      if(req.method!=="POST"||req.url!=="/v1/operation")return send(res,404,{error:"not found"});
      const auth=req.headers.authorization;
      if(typeof auth!=="string"||!/^Bearer [0-9a-f]{64}$/.test(auth))return send(res,403,{error:"refused"});
      if(req.headers["content-type"]!=="application/json")return send(res,415,{error:"unsupported media"});
      let size=0;const chunks=[];
      for await(const chunk of req){size+=chunk.length;if(size>MAX_BODY){send(res,413,{error:"too large"});return;}chunks.push(chunk);}
      const request=JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const op=store.authorizeBroker(auth.slice(7),request);
      let result;
      try{
        result=await (op.kind==="repo.read"?readFile(op):infer(op));
      }catch{return send(res,502,{error:"provider failed"});}
      // Providers must return bounded plain-text results, not headers or credentials.
      if(typeof result!=="string"||Buffer.byteLength(result)>MAX_BODY)return send(res,502,{error:"invalid provider response"});
      return send(res,200,{result});
    }catch{
      if(!res.headersSent)send(res,403,{error:"refused"});
    }
  };
}
export function createBrokerServer(tls,deps){
  if(!tls?.key||!tls?.cert)throw Error("TLS required");
  const server=createServer(tls,brokerHandler(deps));
  server.requestTimeout=15000;
  server.headersTimeout=10000;
  server.maxHeadersCount=24;
  return server;
}
