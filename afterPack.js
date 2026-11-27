const fs=require('fs'),path=require('path'),ResEdit=require('resedit');
exports.default=async function(ctx){
  if(ctx.electronPlatformName!=='win32')return;
  const exe=path.join(ctx.appOutDir,'ALL.x.exe');
  const data=fs.readFileSync(exe);
  const ex=ResEdit.NtExecutable.from(data,{ignoreCert:true});
  const res=ResEdit.NtExecutableResource.from(ex);
  const ico=ResEdit.Data.IconFile.from(fs.readFileSync(path.join(__dirname,'icon.ico')));
  const groups=ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  const id=groups.length?groups[0].id:1, lang=groups.length?groups[0].lang:1033;
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries,id,lang,ico.icons.map(i=>i.data));
  const vi=ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0];
  if(vi){vi.setStringValues({lang:1033,codepage:1200},{FileDescription:'ALL.x - Painel de Live',ProductName:'ALL.x',CompanyName:'ALL.x',OriginalFilename:'ALL.x.exe',InternalName:'ALL.x'});const v=(ctx.packager.appInfo.version||'1.0.0').split('.').map(Number);vi.setFileVersion(v[0],v[1]||0,v[2]||0,0);vi.setProductVersion(v[0],v[1]||0,v[2]||0,0);vi.outputToResourceEntries(res.entries)}
  res.outputResource(ex);fs.writeFileSync(exe,Buffer.from(ex.generate()));
  console.log('icon+version set on',exe);
};
