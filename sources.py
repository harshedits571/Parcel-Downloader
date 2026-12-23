import re
from urllib.parse import urlsplit,parse_qs

def canonical(link):
    u=urlsplit(link.strip())
    h=(u.hostname or '').removeprefix('www.')
    p=u.path.rstrip('/')
    if u.scheme!='https' or u.username!=None or u.port or '\\' in link or not u.netloc.isascii():
        raise ValueError()
    if h in ('youtube.com','m.youtube.com','music.youtube.com','youtu.be'):
        q=parse_qs(u.query)
        if h=='youtu.be': v=p[1:]
        elif p=='/watch': v=q.get('v',[''])[0]
        elif p=='/playlist' and re.fullmatch(r'[\w-]{6,100}',q.get('list',[''])[0]):
            return 'https://www.youtube.com/playlist?list='+q['list'][0]
        elif re.fullmatch('/(shorts|embed|live)/[^/]+',p): v=p.split('/')[-1]
        else: raise ValueError()
        if re.fullmatch('[a-zA-Z0-9_-]{11}',v): return 'https://www.youtube.com/watch?v='+v
    for host,path,target in [
        ('instagram.com',r'/(?:[\w.]+/)?(?:reels?|p|tv)/[\w-]+','www.instagram.com'),
        ('tiktok.com',r'/(?:@[\w.-]+/video/\d+|t/\w+)','www.tiktok.com'),
        ('vm.tiktok.com',r'/\w+','vm.tiktok.com'),('vt.tiktok.com',r'/\w+','vt.tiktok.com'),
        ('vimeo.com',r'/\d+','vimeo.com'),
        ('interactive-examples.mdn.mozilla.net','/media/cc0-videos/flower[.]mp4','interactive-examples.mdn.mozilla.net')]:
        if h==host and re.fullmatch(path,p,re.ASCII):
            return 'https://'+target+p+('/' if h.endswith(('instagram.com','vm.tiktok.com','vt.tiktok.com')) else '')
    raise ValueError()
