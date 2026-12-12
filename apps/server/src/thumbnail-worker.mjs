import sharp from 'sharp';

// Bound libvips threads inside this isolated worker process so cold thumbnail
// bursts cannot starve the Central HTTP process's libuv pool or CPU cores.
sharp.concurrency(1);
sharp.cache(false);

const DECODED_MIME={jpeg:'image/jpeg',png:'image/png',webp:'image/webp',gif:'image/gif'};

async function renderFile(bytes,mimeType,format){
  let decoded;
  try{decoded=(await sharp(bytes).metadata()).format;}catch{decoded=undefined;}
  if(DECODED_MIME[decoded??'']!==mimeType)return {ok:false,status:404};
  try{
    const pipeline=sharp(bytes,{limitInputPixels:24_000_000}).rotate().flatten({background:'#ffffff'}).resize({width:480,height:480,fit:'inside',withoutEnlargement:true});
    const output=await (format==='webp'?pipeline.webp({quality:74}):pipeline.jpeg({quality:72})).toBuffer();
    return {ok:true,bytes:output};
  }catch{
    return {ok:false,status:404};
  }
}

async function renderCapture(bytes,format){
  try{
    const pipeline=sharp(bytes,{limitInputPixels:24_000_000}).resize({width:480,height:480,fit:'inside',withoutEnlargement:true});
    const output=await (format==='webp'?pipeline.webp({quality:74}):pipeline.jpeg({quality:72})).toBuffer();
    return {ok:true,bytes:output};
  }catch{
    return {ok:false,status:404};
  }
}

process.on('message',async message=>{
  if(!message||typeof message!=='object'||typeof message.id!=='number')return;
  const {id,kind,bytes,mimeType,format}=message;
  try{
    const input=Buffer.isBuffer(bytes)?bytes:Buffer.from(bytes);
    const result=kind==='file'
      ?await renderFile(input,mimeType,format)
      :await renderCapture(input,format);
    if(process.connected)process.send({id,...result});
  }catch{
    if(process.connected)process.send({id,ok:false,status:404});
  }
});
