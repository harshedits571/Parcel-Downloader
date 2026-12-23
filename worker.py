import sys,os,json,ipaddress,socket,time,subprocess,re,hashlib
from pathlib import Path
from urllib.parse import urlsplit
from sources import canonical

def guard(event,args):
    if event=='socket.connect' and isinstance(args[1],tuple):
        host,port,*_=args[1]
        ip=ipaddress.ip_address(host)
        ip= getattr(ip,'ipv4_mapped',None) or ip
        if port not in (80,443) or not ip.is_global or ip.is_multicast or ip.is_reserved or ip in ipaddress.ip_network('64:ff9b::/96'):
            raise PermissionError('Restricted network')
sys.addaudithook(guard)
import yt_dlp
from yt_dlp.downloader.http import HttpFD
from yt_dlp.downloader.hls import HlsFD
from yt_dlp.downloader.dash import DashSegmentsFD

def emit(**data):
    print(json.dumps(data,ensure_ascii=True),flush=True)

class Stop(Exception): pass
class NativeHLS(HlsFD):
    @classmethod
    def can_download(cls, manifest, info_dict, allow_unplayable_formats=False):
        if not super().can_download(manifest,info_dict) or re.search(r'#EXT-X-KEY:METHOD=(?!NONE)',manifest):
            raise Stop('Unsupported live or encrypted playlist.')
        return True
class Log:
    def debug(self,*a):pass
    warning=error=debug

class Safe(yt_dlp.YoutubeDL):
    def urlopen(self,req):
        u=urlsplit(req if isinstance(req,str) else req.url)
        if u.scheme not in ('http','https') or u.username is not None or u.port not in (None,80,443):
            raise Stop('Unsupported media address.')
        return super().urlopen(req)

def check(x):
    if x.get('availability') not in [None,'public','unlisted'] or x.get('is_live') or x.get('has_drm') or x.get('age_limit',0) and x['age_limit']>=18:
        raise Stop('Only public, unrestricted recordings are supported.')

def ff(inputs,mode,kind,rate):
    args=['ffmpeg','-nostdin','-loglevel','error','-y']
    for path in inputs:
        args+=['-protocol_whitelist','file','-format_whitelist','mov,matroska,webm,mpegts,mp3,aac,ogg,flac,wav,flv,mpeg','-i',path]
    args+=['-map_metadata','-1','-map_chapters','-1']
    if mode=='audio':
        args+=['-map','0:a:0','-vn']
        ext=kind if kind!='copy' else 'mka'
        codec={'copy':'copy','mp3':'libmp3lame','m4a':'aac','opus':'libopus','wav':'pcm_s16le','flac':'flac'}[kind]
        args+=['-c:a',codec]
        if kind in ('mp3','m4a','opus'):args+=['-b:a',str(rate)+'k']
    else:
        ext=kind
        args+=['-map','0:v:0']
        if mode=='both':args+=['-map',str(len(inputs)-1)+':a:0']
        if kind=='compatible':
            ext='mp4'
            args+=['-c:v','libx264','-preset','veryfast','-crf','18','-pix_fmt','yuv420p','-c:a','aac','-b:a','192k','-threads','4']
        else:args+=['-c','copy']
    out='finished.'+ext
    if subprocess.run([*args,out],stderr=subprocess.DEVNULL).returncode:
        raise Stop('Could not package these tracks. Try MKV, another track or another output format.')
    return out

def run(d):
    link=canonical(d['link'])
    opts=dict(quiet=True,no_warnings=True,logger=Log(),proxy='',js_runtimes={'node':{}},cachedir=False,concurrent_fragment_downloads=8,retries=5,fragment_retries=5,extractor_retries=1,socket_timeout=18,skip_unavailable_fragments=False,hls_prefer_native=True,fixup='never',continuedl=True,playlistend=100,extract_flat='in_playlist',external_downloader={'default':'native'},noplaylist='/playlist?' not in link)
    opts['source_address']='0.0.0.0'
    with Safe(opts) as y:
        x=y.extract_info(link,download=False)
        check(x)
        if 'entries' in x:
            entries=list(x['entries'])
            if d.get('item') is None:
                items=[]
                for i,e in enumerate(entries):
                    if not e:continue
                    target=None
                    if e.get('_type') in ('url','url_transparent'):
                        try:target=canonical(e['url'])
                        except ValueError:continue
                    items.append(dict(title=e.get('title') or f'Clip {i+1}',link=target or link,item=None if target else i))
                if not items:raise Stop('No public video entries available.')
                return emit(status='list',items=items,title=x.get('title'))
            x=entries[d['item']]
            check(x)
        formats={}
        for f in reversed(x.get('formats') or [x]):
            if f.get('has_drm') or f.get('protocol') not in ('https','http','m3u8_native','http_dash_segments') or not f.get('url','').startswith(('https://','http://')):continue
            if f.get('vcodec')=='none' and f.get('acodec')=='none':continue
            info={k:f.get(k) for k in 'format_id ext width height fps vcodec acodec tbr abr language format_note filesize filesize_approx'.split()}
            key=hashlib.sha256(str((x['id'],*[info[k] for k in 'format_id ext width height vcodec acodec language'.split()])).encode()).hexdigest()[:24]
            formats[key]=(dict(info,key=key),f)
        if not formats:raise Stop('No downloadable, unprotected streams found.')
        if not d.get('mode'):
            return emit(status='formats',title=x.get('title','Video'),duration=x.get('duration'),formats=[a for a,b in formats.values()])
        mode=d['mode']
        keys=[d['audio']] if mode=='audio' else [d['video']]
        if mode=='both' and d.get('audio') and d['audio']!=keys[0]:keys.append(d['audio'])
        files=[]
        for i,key in enumerate(keys):
            if key not in formats:raise Stop('Streams have changed. Check the link again.')
            info,f=formats[key]
            fn='track'+str(i)
            files.append(fn)
            if Path(fn).exists():continue
            last=0
            def progress(p):
                nonlocal last
                if time.monotonic()-last<.35:return
                last=time.monotonic()
                emit(status='downloading',track=i+1,count=len(keys),size=p.get('total_bytes') or p.get('total_bytes_estimate'),done=p.get('downloaded_bytes'),speed=p.get('speed'),eta=p.get('eta'))
            data={**x,**f,'http_headers':{**(x.get('http_headers') or {}),**(f.get('http_headers') or {})}}
            fd={'http_dash_segments':DashSegmentsFD,'m3u8_native':NativeHLS}.get(f['protocol'],HttpFD)(y,opts)
            fd.add_progress_hook(progress)
            ok,_=fd.download(fn,data)
            if not ok or not Path(fn).stat().st_size or (info['filesize'] and Path(fn).stat().st_size!=info['filesize']):
                Path(fn).unlink(missing_ok=True)
                raise Stop('Incomplete stream. Retry the transfer.')
        emit(status='processing')
        out=ff(files,mode,d['kind'],d['rate'])
        for f in files:Path(f).unlink()
        emit(status='ready',out=out,size=Path(out).stat().st_size,title=x.get('title','Media'))

if __name__=='__main__':
    try:run(json.load(sys.stdin))
    except Stop as e:emit(status='failed',error=str(e))
    except Exception as e:
        msg=str(e).lower()
        reason='The service did not return a playable public stream.'
        for token,txt in [('429','Source rate limit reached. Try later.'),('403','Source denied access.'),('sign in','Source requires verification or sign-in.'),('login','Source requires login.'),('timed out','Source timed out. Check your connection and retry.'),('certificate','Source TLS verification failed.'),('drm','Protected media is unavailable.'),('region','Unavailable in this region.'),('unavailable','Media unavailable from this connection.')]:
            if token in msg:reason=txt;break
        for token,txt in [('confirm you','Source requires visitor verification.'),('not a bot','Source requires visitor verification.'),('requested format','No usable formats returned by this connection.'),('not available','This content is unavailable on this connection.'),('no video formats','No public video formats returned.'),('unable to download','Could not retrieve the source page or player response.'),('restricted network','Source resolved to a restricted network.'),('network is unreachable','The source could not be reached.'),('nsig','Player signature verification failed.'),('challenge solving','Player could not be processed.'),('javascript runtime','JavaScript runtime unavailable.'),('premieres','This video has not premiered yet.'),('playback on other websites','External playback is disabled.')]:
            if token in msg and reason.startswith('The service'):reason=txt;break
        if 'youtube' in msg and reason.startswith('The service'):reason='YouTube did not provide a playable format on this connection. Check availability or try the Windows app.'
        if 'instagram' in msg and reason.startswith('The service'):reason='Instagram did not return public media. This post may require login.'
        if 'tiktok' in msg and reason.startswith('The service'):reason='TikTok did not return a video. Check regional availability.'
        if os.getenv('PARCEL_DEBUG'):raise
        emit(status='failed',error=reason)
