import subprocess as sp,numpy as np,pathlib as p,json
root=p.Path("backend/uploads")
ff='ffmpeg'
def pcm(path):
 return np.frombuffer(sp.check_output([ff,'-v','error','-threads','2','-i',str(path),'-vn','-ac','2','-ar','44100','-f','s16le','-']),'<i2').reshape(-1,2).astype(float)
o=pcm(root/'projects/SS2/episodes/ep_6/video/ep_6_source.mp4')
def rms(x):return round(float(np.sqrt(np.mean(x*x))),3)
for key in ['ca056fea95326d688f5511f712bd4dc5','0e340f7363e45454c439e06a3ded3837']:
 d=root/'cache/separation'/key
 if not (d/'selective_clean_bgm.wav').exists():continue
 s=pcm(d/'no_vocals_full.wav');m=pcm(d/'selective_clean_bgm.wav')
 print(key,'PCM16 RMS original stem smart smart-original smart-stem')
 for name,a,b in [('speech',.3,2),('gap',2.19,2.23),('gap',6.6,7.08),('gap_core',6.7,7),('skipTts',29,30.08),('gap',30.08,31.01)]:
  x,y,z=[v[round(a*44100):round(b*44100)] for v in [o,s,m]]
  print(name,a,b,*map(rms,[x,y,z,z-x,z-y]))
