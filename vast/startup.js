// Provider messages can include credentials, URLs or shell strings. Only persist
// our own bounded categories. Never forward raw output to the owner or logs.
const messages = {
  checking:'Memeriksa status mesin di Vast.ai',
  creating:'Vast.ai sedang menyiapkan mesin',
  scheduling:'Menunggu jadwal mesin di Vast.ai',
  loading:'Mengunduh atau menyiapkan Docker',
  inactive:'Mesin belum aktif',
  starting:'Menunggu Vast.ai menyalakan mesin',
  running:'Vast.ai melaporkan mesin aktif, menunggu koneksi program render',
  fetch:'Permintaan program render diterima, menunggu konfirmasi dari mesin',
  setup:'Program terhubung, menyiapkan lingkungan',
  packages:'Memasang dependensi dan menyiapkan model',
  'apt-index':'Memeriksa daftar paket sistem',
  'apt-download':'Mengunduh alat sistem',
  'apt-retry':'Mencoba lagi melalui arsip resmi Ubuntu',
  'apt-install':'Memasang alat sistem dari berkas yang sudah diunduh',
  'apt-check':'Memeriksa Git, FFmpeg, FFprobe dan kompiler',
  source:'Mengambil kode ComfyUI',
  nodes:'Menyiapkan node ComfyUI',
  archive:'Mengambil arsip cadangan dan memeriksa versinya',
  python:'Memasang paket Python',
  cuda:'Memeriksa GPU dan CUDA',
  guide:'Membuat panduan gerak di CPU mesin Vast.ai',
  models:'Menyiapkan model dan referensi',
  comfy:'Menjalankan ComfyUI',
  ready:'ComfyUI siap, memulai render',
  unavailable:'Status mesin belum tersedia dari Vast.ai',
  blocked:'Vast.ai menolak pemeriksaan status mesin',
  missing:'Mesin belum ditemukan di daftar Vast.ai',
  offline:'Mesin Vast.ai tidak tersambung',
  stopped:'Mesin berhenti sebelum video diterima',
  exited:'Program pada mesin Vast.ai berhenti',
  error:'Vast.ai melaporkan masalah saat menyalakan mesin',
  disk:'Ruang disk mesin tidak cukup',
  image:'Vast.ai tidak dapat menemukan atau mengakses image Docker',
  driver:'Driver mesin tidak mendukung CUDA yang diperlukan',
  network:'Unduhan Docker terkendala jaringan',
  throttled:'Unduhan Docker dibatasi penyedia',
  bootstrap:'Mesin tidak dapat mengambil program Vanta',
  runtime:'Program tidak bisa dijalankan di lingkungan Python mesin',
  dependency:'Instalasi dependensi gagal',
  weights:'Unduhan atau verifikasi model gagal',
  hardware:'Pemeriksaan jumlah GPU atau CUDA gagal'
};
export const workerStages = new Set(['packages','apt-index','apt-download','apt-retry','apt-install','apt-check','source','nodes','archive','python','cuda','guide','models','comfy','ready']);
export const bootFailures = new Set(['bootstrap','runtime','dependency','weights','hardware']);
export const startupText=code=>Object.hasOwn(messages,code)?messages[code]:messages.checking;
export function machineState(instance) {
  if(!instance)return 'missing';
  const actual=String(instance.actual_status ?? '').trim().toLowerCase();
  const current=String(instance.cur_state ?? '').trim().toLowerCase();
  // A provisioning sub-state is not proof that a container is running.
  // In particular null/loading + cur_state=running can precede the image pull.
  const state=actual || (current==='running'?'':current);
  const msg=typeof instance.status_msg==='string'?instance.status_msg.slice(0,2000):'';
  if(/no space left|insufficient disk|disk quota exceeded/i.test(msg))return 'disk';
  if(/manifest unknown|pull access denied|manifest .*not found|no matching manifest|repository does not exist/i.test(msg))return 'image';
  if(/unsatisfied condition.*cuda|driver version is insufficient|driver.*too old/i.test(msg))return 'driver';
  if(['exited','offline','stopped','error'].includes(state))return state;
  if(state==='running')return 'running';
  if(/too many requests|toomanyrequests|rate limit/i.test(msg))return 'throttled';
  if(/i\/o timeout|connection timed out|dial tcp|network is unreachable|tls handshake timeout/i.test(msg))return 'network';
  if(['creating','scheduling','loading'].includes(state))return state;
  if(state==='created')return 'creating';
  if(['connecting','starting'].includes(state))return 'starting';
  // Some hosts have downloaded the image but still expose Start in the console.
  // A loaded image alone is never evidence of a running worker.
  if(/pulling|downloading|extracting/i.test(msg))return 'loading';
  if(current==='running')return 'unavailable';
  if(['inactive','loaded'].includes(state) || /^Successfully loaded\s/i.test(msg.trim()))return 'inactive';
  return 'unavailable';
}

// Executed before third-party Python modules are available. Fetching worker.py
// provides the first authenticated signal from the machine. Keep retries bounded.
export const bootstrap=String.raw`import os,urllib.request as u,urllib.error as e,runpy,pathlib,time,sys,subprocess,hashlib,tempfile,http.client
base=os.environ["VANTA_JOB_URL"]
headers={"Authorization":"Bearer "+os.environ["VANTA_JOB_TOKEN"]}
class NoRedirect(u.HTTPRedirectHandler):
    def redirect_request(self,*args):
        return None
opener=u.build_opener(NoRedirect)
def fail(code):
    try:
        req=u.Request(base+"/startup/"+code,data=b"",headers=headers)
        opener.open(req,timeout=8).close()
    except OSError:
        pass
    sys.exit(1)
p=pathlib.Path(tempfile.gettempdir())/"vanta-worker.py"
# A host may restart the entrypoint while it processes the destroy request.
# Only a normal worker return confirms the MP4. Never suppress crash recovery.
done=p.with_name("vanta-delivered-"+hashlib.sha256(base.encode()).hexdigest())
if done.is_file():
    sys.exit(0)
for attempt in range(8):
    try:
        req=u.Request(base+"/worker.py",headers=headers)
        with opener.open(req,timeout=20) as res:
            data=res.read()
        if not data.strip():
            raise OSError("empty worker")
        compile(data,str(p),"exec")
        p.write_bytes(data)
        break
    except e.HTTPError as err:
        if err.code in (401,403,410):
            sys.exit(1)
    except (OSError,SyntaxError,http.client.HTTPException):
        pass
    time.sleep(4)
else:
    fail("bootstrap")
try:
    try:
        import requests
    except ModuleNotFoundError:
        subprocess.run([sys.executable,"-m","pip","install","--disable-pip-version-check","requests>=2.32,<3"],check=True,timeout=70)
    runpy.run_path(str(p),run_name="__main__")
except Exception:
    fail("runtime")
try:
    done.touch(exist_ok=False)
except OSError:
    pass  # An optional local marker cannot invalidate a confirmed receipt.
`;
