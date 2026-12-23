import asyncio,os,time,tempfile,secrets,sys,json,signal,subprocess,re
from pathlib import Path
import uvicorn
from fastapi import FastAPI,Request,HTTPException
from fastapi.responses import FileResponse,Response
from typing import Literal
from pydantic import BaseModel, Field
from sources import canonical

root=Path(__file__).resolve().parent
cloud=bool(os.getenv('RENDER_EXTERNAL_HOSTNAME'))
host=os.getenv('RENDER_EXTERNAL_HOSTNAME','127.0.0.1:4190')
origin=('https://' if cloud else 'http://')+host
site='https://parcel-drive-downloads.harshks7890.chatgpt.site'
jobs={}
slots=asyncio.Semaphore(1 if cloud else 3)
usage=0
app=FastAPI(docs_url=None,redoc_url=None,openapi_url=None)

class Selection(BaseModel):
    link:str=Field(max_length=2048)
    item:int|None=Field(default=None,ge=0,lt=100)
    mode:Literal['audio','video','both']|None=None
    video:str=Field(default='',max_length=24)
    audio:str=Field(default='',max_length=24)
    kind:Literal['copy','mp3','opus','m4a','wav','flac','mkv','mp4','webm','compatible']='mkv'
    rate:Literal[64,96,128,160,192,256,320]=192

@app.middleware('http')
async def secure(r:Request,next):
    inline=r.headers.get('origin')==site and r.url.path.startswith('/api/') and (cloud or os.getenv('PARCEL_INLINE')=='1')
    if r.url.path!='/health' and (r.headers.get('host')!=host or (r.method=='POST' and ((not inline and r.headers.get('origin')!=origin) or r.headers.get('content-type')!='application/json' or not r.headers.get('content-length','').isdigit() or int(r.headers['content-length'])>8192))):
        return Response(status_code=403)
    res=Response(status_code=204) if inline and r.method=='OPTIONS' else await next(r)
    if inline:
        res.headers.update({'Access-Control-Allow-Origin':site,'Vary':'Origin','Access-Control-Allow-Methods':'POST, GET','Access-Control-Allow-Headers':'Content-Type','Access-Control-Max-Age':'600'})
        if not cloud:res.headers['Access-Control-Allow-Private-Network']='true'
    res.headers.update({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"})
    return res

@app.get('/health')
def health():return {'parcel':True,'cloud':cloud}
@app.get('/')
def home():return FileResponse(root/'index.html')
@app.get('/{asset}')
def assets(asset:str):
    if asset not in ('style.css','app.js'):raise HTTPException(404)
    return FileResponse(root/asset)

async def execute(j):
    proc=None
    try:
        async with slots:
            j['state']={'status':'checking'}
            proc=await asyncio.create_subprocess_exec(sys.executable,str(root/'worker.py'),cwd=j['tmp'].name,stdin=-1,stdout=-1,stderr=-3,start_new_session=os.name!='nt',limit=4194304)
            proc.stdin.write(json.dumps(j['args']).encode())
            proc.stdin.close()
            async with asyncio.timeout((900 if cloud else 43200) if j['args']['mode'] else 150):
                while True:
                    try:line=await asyncio.wait_for(proc.stdout.readline(),2)
                    except TimeoutError:line=None
                    if line==b'':break
                    if cloud and sum(p.stat().st_size for p in Path(j['tmp'].name).glob('*') if p.is_file())>360*1024**2:
                        j['state']=dict(status='failed',error='Free server limit reached. Use Windows for large files.')
                        return
                    if line:j['state']=json.loads(line)
                if await proc.wait() or j['state']['status'] not in ('ready','list','formats','failed'):raise ValueError()
    except TimeoutError:j['state']=dict(status='failed',error='The source took too long. Retry later.')
    except Exception:j['state']=dict(status='failed',error='Transfer interrupted. Retry or select another format.')
    finally:
        if proc and proc.returncode is None:
            try:
                if os.name=='nt':subprocess.run(['taskkill','/PID',str(proc.pid),'/T','/F'],capture_output=True)
                else:os.killpg(proc.pid,signal.SIGKILL)
            except ProcessLookupError:pass
            await proc.wait()
        j['time']=time.time()

async def expire(key):
    while key in jobs:
        await asyncio.sleep(60)
        j=jobs.get(key)
        if j and j['task'].done() and time.time()-j['time']>(600 if cloud else 7200):
            jobs.pop(key)['tmp'].cleanup()

@app.post('/api/job')
async def create(d:Selection):
    try:d.link=canonical(d.link)
    except ValueError:raise HTTPException(400,'Use a supported HTTPS video or playlist link.')
    if len(jobs)>=(24 if cloud else 150) or sum(not j['task'].done() for j in jobs.values())>=8:raise HTTPException(429,'Queue full. Remove finished items or retry later.')
    key=secrets.token_urlsafe(24)
    j=jobs[key]=dict(tmp=tempfile.TemporaryDirectory(ignore_cleanup_errors=True),args=d.model_dump(),state=dict(status='queued'))
    j['task']=asyncio.create_task(execute(j))
    asyncio.create_task(expire(key))
    return dict(id=key)

def get(key):
    if key not in jobs:raise HTTPException(404,'Session expired. Check the link again.')
    return jobs[key]

@app.get('/api/{key}')
async def status(key:str):return get(key)['state']

@app.post('/api/{key}/{action}')
async def change(key:str,action:Literal['pause','resume','remove']):
    j=get(key)
    if j.get('busy'):raise HTTPException(409)
    j['busy']=True
    try:
        if action=='resume':
            if j['state']['status'] not in ('failed','paused') or not j['task'].done():raise HTTPException(409)
            j['state']=dict(status='queued')
            j['task']=asyncio.create_task(execute(j))
        else:
            if not j['task'].done():
                j['task'].cancel()
                await asyncio.gather(j['task'],return_exceptions=True)
                if j['state']['status']!='ready':j['state']=dict(status='paused')
                j['time']=time.time()
            if action=='remove':jobs.pop(key)['tmp'].cleanup()
    finally:j['busy']=False
    return j['state']

@app.get('/api/{key}/save')
@app.get('/media/{key}/content')
async def save(key:str,request:Request):
    global usage
    j=get(key)
    s=j['state']
    if s['status']!='ready':raise HTTPException(409)
    if cloud and usage+s['size']>512*1024**2:raise HTTPException(429,'Free session bandwidth limit reached.')
    j['time']=time.time()
    usage+=s['size']
    name=re.sub(r'[^\w .()-]','_',s['title'])[:100].strip('. ') or 'Media'
    fn=None if request.headers.get('origin')==site or (not cloud and request.url.path.startswith('/media/')) else 'Parcel - '+name+Path(s['out']).suffix
    return FileResponse(Path(j['tmp'].name)/s['out'],filename=fn,media_type='application/octet-stream')

if __name__=='__main__':
    uvicorn.run(app,host='0.0.0.0' if cloud else '127.0.0.1',port=int(os.getenv('PORT','10000')) if cloud else 4190,access_log=False,proxy_headers=False)
