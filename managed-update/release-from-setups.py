"""Offline delta builder. Compare two verified extracted new-PC kits; never publish."""
import hashlib, json, pathlib, subprocess, sys, zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent

def read_kit(folder):
    kit = pathlib.Path(folder).resolve() / 'setup'
    info = json.loads((kit / 'package-checksum.json').read_text())
    archive = (kit / info['file']).resolve()
    if archive.parent != kit or archive.stat().st_size != info['bytes']:
        raise ValueError('Invalid package path or size')
    with archive.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != info['sha256']:
            raise ValueError('Package checksum mismatch')
    inventory = json.loads((kit / 'file-checksums.json').read_text())
    expected = {r['file']: r['sha256'] for r in inventory}
    with zipfile.ZipFile(archive) as z:
        if len(z.namelist()) != len(expected) or set(z.namelist()) != set(expected):
            raise ValueError('Package inventory mismatch')
        files = {name: z.read(name) for name in expected}
    for name, content in files.items():
        if hashlib.sha256(content).hexdigest() != expected[name]:
            raise ValueError('File checksum mismatch: ' + name)
    template = json.loads(files['managed-update/template.json'])
    if template.get('policy') != 'application-v2':
        raise ValueError('Both kits must use the new-PC application-v2 policy')
    return info, template, files

def main(spec_file):
    spec = json.loads(pathlib.Path(spec_file).read_text())
    old, trust, before = read_kit(spec['previousSetup'])
    new, next_trust, after = read_kit(spec['nextSetup'])
    if trust != next_trust:
        raise ValueError('Updater trust/configuration changes require separate maintenance')
    removed = set(before) - set(after)
    if removed:
        raise ValueError('File deletion requires separate maintenance: ' + ', '.join(sorted(removed)))
    # No extraction of archive paths. The signer validates every changed path.
    import base64
    changes = [{'file': name, 'from': [hashlib.sha256(before[name]).hexdigest() if name in before else None],
                'data': base64.b64encode(content).decode()}
               for name, content in after.items() if before.get(name) != content]
    signing = dict(spec, version=new['version'], previousVersion=old['version'],
                   channel=trust['channel'], backend=trust['backend'], keys=trust['keys'], files=changes)
    script = r"""
const fs=require('fs'),crypto=require('crypto'),path=require('path');
const p=require('./managed-update/protocol.cjs'),{build}=require('./managed-update/release.cjs');
let input='';process.stdin.on('data',b=>input+=b);process.stdin.on('end',()=>{
 try {
  const s=JSON.parse(input),out=path.resolve(s.output),keyId=s.keyId||'primary';
  if(fs.existsSync(out))throw Error('Output already exists');
  if(p.compare(s.version,s.previousVersion)<=0)throw Error('Next version must be newer');
  const blocked=s.files.filter(f=>!p.allowedFile(f.file,p.POLICY));
  if(blocked.length)throw Error('Separate maintenance required: '+blocked.map(f=>f.file).join(', '));
  const privateKey=crypto.createPrivateKey({key:fs.readFileSync(s.privateKeyFile),passphrase:process.env.KIOSK_SIGNING_PASSPHRASE});
  const pub=crypto.createPublicKey(privateKey).export({type:'spki',format:'der'});
  if(!s.keys[keyId]||!pub.equals(crypto.createPublicKey(s.keys[keyId]).export({type:'spki',format:'der'})))throw Error('Signing key does not match installed kiosk trust');
  const result=build({...s,keyId,privateKey,policy:p.POLICY,targetKioskIds:['SELECT-IN-SUPER-ADMIN'],files:s.files.map(f=>({...f,bytes:Buffer.from(f.data,'base64')}))});
  fs.mkdirSync(path.dirname(out),{recursive:true});
  fs.writeFileSync(out,JSON.stringify({manifest:result.manifest,artifact:result.bytes.toString('base64')}),{flag:'wx'});
  console.log(JSON.stringify({file:out,version:s.version,from:s.previousVersion,changedFiles:s.files.length,published:false}));
 }catch(e){console.error(e.message);process.exitCode=1;}
});
"""
    subprocess.run(['node', '-e', script], cwd=ROOT, input=json.dumps(signing), text=True, check=True)

if __name__ == '__main__':
    if len(sys.argv) != 2:
        raise SystemExit('Usage: python managed-update/release-from-setups.py release-spec.json')
    main(sys.argv[1])
