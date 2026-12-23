const $=id=>document.getElementById(id), wait=ms=>new Promise(r=>setTimeout(r,ms))
let source, formats, mode, cloud, pending
const bytes=n=>n? n>1048576?(n/1048576).toFixed(1)+' MB':Math.ceil(n/1024)+' KB':''
const tell=m=>$('notice').textContent=m
async function api(path,data){
 const r=await fetch('/api/'+path,data?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{})
 const x=await r.json()
 if(!r.ok)throw Error(typeof x.detail==='string'?x.detail:'Could not complete this action. Try again.')
 return x
}
fetch('/health').then(r=>r.json()).then(x=>{
 cloud=x.cloud
 $('env').textContent=cloud?'FREE SERVER':'ON THIS PC'
 $('limits').textContent=cloud?'Save within 10 minutes. Shared limit of 360 MB working space per job including output. Server restarts clear transfers.':'Save within two hours. Keep the Parcel server running until your files are saved.'
})
function button(label,fn){
 let b=document.createElement('button');b.textContent=label
 b.onclick=async()=>{b.disabled=true;try{await fn()}catch(e){tell(e.message)}finally{b.disabled=false}}
 return b
}
function select(id,items){
 $(id).replaceChildren(...items.map(([value,text])=>new Option(text,value)))
}
function label(f,a){
 const dim=f.height?(f.width?f.width+' × ':'')+f.height+'p':null
 const rate=a?f.abr||(f.vcodec==='none'?f.tbr:null):f.tbr
 return [a?f.language:dim,!a&&f.fps&&f.fps+' fps',f.ext,a?f.acodec:f.vcodec,rate&&Math.round(rate)+' kbps',f.format_note,f.filesize?bytes(f.filesize):f.filesize_approx?'~'+bytes(f.filesize_approx):'', '#'+f.format_id].filter(Boolean).join(' · ')
}
function switchMode(m){
 mode=m
 for(const b of document.querySelectorAll('[data-mode]'))b.setAttribute('aria-pressed',m===b.dataset.mode)
 $('al').hidden=m==='video';$('vl').hidden=m==='audio'
 select('kind',m==='audio'?[['copy','Original audio · MKA'],['mp3','MP3'],['m4a','AAC · M4A'],['opus','Opus'],['flac','FLAC'],['wav','WAV']]:[['mkv','MKV · original quality'],['mp4','MP4 · stream copy'],['webm','WebM · stream copy'],['compatible','MP4 · encode H.264 / AAC']])
 audioOptions()
}
function audioOptions(){
 const v=formats.find(f=>f.key===$('video').value)
 const aud=formats.filter(f=>f.acodec!=='none')
 const choices=aud.map(f=>[f.key,label(f,true)])
 if(mode==='both'&&v&&v.acodec!=='none')choices.unshift(['','Included audio'])
 select('audio',choices)
 summary()
}
function summary(){
 const k=$('kind').value
 $('rl').hidden=!['mp3','m4a','opus'].includes(k)
 $('summary').textContent=['mp4','webm'].includes(k)?'Requires compatible codecs. MKV supports more tracks.':['copy','mkv'].includes(k)?'Stream copy · no re-encoding':'Conversion may take longer. It cannot add source detail.'
}
$('kind').onchange=summary;$('video').onchange=audioOptions
select('rate',[192,320,256,160,128,96,64].map(n=>[n,n+' kbps']))
for(const b of document.querySelectorAll('[data-mode]'))b.onclick=()=>switchMode(b.dataset.mode)
async function inspect(args){
 if(pending)return
 pending=true;$('find').disabled=true;$('result').hidden=true
 tell('Checking the source for available streams…')
 let id
 try{
 source=args;id=(await api('job',args)).id
 while(true){
 await wait(850)
 const s=await api(id)
 if(s.status==='failed')throw Error(s.error)
 if(!['list','formats'].includes(s.status))continue
 $('title').textContent=s.title;$('choices').replaceChildren();$('options').hidden=s.status==='list'
 if(s.items){
 tell('Select one clip to check its formats. Up to 100 entries are shown.')
 for(const [i,x] of s.items.entries())$('choices').append(button((i+1)+'. '+x.title,()=>inspect({link:x.link,item:x.item})))
 }else{
 formats=s.formats
 const video=formats.filter(f=>f.vcodec!=='none'),audio=formats.some(f=>f.acodec!=='none')
 for(const b of document.querySelectorAll('[data-mode]'))b.hidden=(b.dataset.mode!=='audio'&&!video.length)||(b.dataset.mode!=='video'&&!audio)
 select('video',video.map(f=>[f.key,label(f,false)]))
 switchMode(video.length?audio?'both':'video':'audio')
 tell('')
 }
 $('result').hidden=false;break
 }
 }catch(e){tell(e.message)}finally{pending=false;$('find').disabled=false;if(id)api(id+'/remove',{}).catch(()=>{})}
}
$('search').onsubmit=e=>{e.preventDefault();inspect({link:$('link').value.trim()})}
$('link').oninput=()=>$('result').hidden=true
let ids=JSON.parse(sessionStorage.parcelJobs||'{}')
function remember(){sessionStorage.parcelJobs=JSON.stringify(ids)}
function monitor(id,title){
 const row=document.createElement('article'),name=document.createElement('b'),msg=document.createElement('p'),bar=document.createElement('progress'),actions=document.createElement('div')
 name.textContent=title;msg.textContent='Queued';row.append(name,msg,bar,actions);$('jobs').prepend(row);$('queue').hidden=false
 let last='',removed=false
 async function action(a){
 await api(id+'/'+a,{})
 if(a==='remove')forget()
 else{last='';if(a==='resume')poll()}
 }
 function forget(){removed=true;delete ids[id];remember();row.remove();$('queue').hidden=!$('jobs').children.length}
 async function poll(){
 while(!removed){
 let s
 try{s=await api(id)}catch(e){msg.textContent=e.message;actions.replaceChildren(button('Reconnect',poll),button('Dismiss',forget));last='';return}
 const st=s.status
 msg.textContent=s.error||({processing:'Packaging tracks…',checking:'Connecting to source…',ready:'Ready · '+bytes(s.size),paused:'Paused',queued:'Queued',downloading:['Track '+s.track+' of '+s.count,bytes(s.done),s.size&&'of '+bytes(s.size),s.speed&&bytes(s.speed)+'/s',s.eta&&s.eta+'s left'].filter(Boolean).join('  ')})[st]
 bar.hidden=['ready','paused','failed'].includes(st)
 if(st==='downloading'&&s.size)bar.value=s.done/s.size;else bar.removeAttribute('value')
 if(st!==last){
 last=st;actions.replaceChildren()
 if(st==='ready'){
 const a=document.createElement('a');a.href='/api/'+id+'/save';a.download=''
 const ext=s.out.split('.').pop(),label='Save '+ext.toUpperCase()+' ↓'
 if(location.hostname==='127.0.0.1'&&window.showSaveFilePicker){
 const save=button(label,async()=>{
  try{
   const dest=await window.showSaveFilePicker({suggestedName:'Parcel - '+s.title.replace(/[^\p{L}\p{N} ._-]/gu,'_').slice(0,90)+'.'+ext})
   const r=await fetch('/media/'+id+'/content')
   if(!r.ok||r.headers.get('content-type')!=='application/octet-stream')throw Error('File unavailable ('+r.status+'). Please retry.')
   let n=0
   await r.body.pipeThrough(new TransformStream({
    transform(chunk,ctrl){n+=chunk.byteLength;msg.textContent='Saving '+bytes(n)+' of '+bytes(s.size);ctrl.enqueue(chunk)},
    flush(){if(n!==s.size)throw Error('Incomplete save. Please retry.')}
   })).pipeTo(await dest.createWritable())
   msg.textContent='Saved · '+dest.name
  }catch(e){if(e.name!=='AbortError')msg.textContent=e.message}
 })
 save.className='save';a.textContent='Browser download';actions.append(save)
 }else{a.className='save';a.textContent=label}
 actions.append(a)
 }
 else if(st==='paused'||st==='failed')actions.append(button(st==='paused'?'Resume':'Retry',()=>action('resume')))
 else if(st!=='processing')actions.append(button('Pause',()=>action('pause')))
 actions.append(button('Remove',()=>action('remove')))
 }
 if(['failed','paused','ready'].includes(st))break
 await wait(1000)
 }
 }
 poll()
}
$('start').onclick=async()=>{
 $('start').disabled=true
 try{
 let {id}=await api('job',{...source,mode,kind:$('kind').value,video:$('video').value,audio:$('audio').value,rate:+$('rate').value})
 ids[id]=$('title').textContent+' · '+$('kind').selectedOptions[0].textContent;remember();monitor(id,ids[id]);$('queue').scrollIntoView({block:'nearest'})
 }catch(e){tell(e.message)}finally{$('start').disabled=false}
}
for(const [id,name] of Object.entries(ids))monitor(id,name)
if(location.hash.startsWith('#source=')){
 const link=new URLSearchParams(location.hash.slice(1)).get('source')
 history.replaceState(null,'','/')
 if(link?.startsWith('https://')&&link.length<=2048){
  $('link').value=link
  inspect({link})
 }
}
