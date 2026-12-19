<?php
declare(strict_types=1);
/** Disposable, fully synthetic large-gallery fixture. Never use a live runtime. */
if (PHP_SAPI !== 'cli') exit(2);
umask(0077);
$opts=getopt('', ['root:', 'runtime:', 'images::']);
$root=$opts['root']??dirname(__DIR__);
$runtime=$opts['runtime']??'';
$count=(int)($opts['images']??12000);
if (!is_string($runtime)||!str_starts_with($runtime,'/tmp/')||str_contains($runtime,'..')||$count<100||$count>50000
    ||!is_string($root)||!is_file($root.'/src/bootstrap.php')||is_link($runtime)||is_file($runtime.'/gallery.sqlite')) {
    fwrite(STDERR,"Require a fresh /tmp runtime and application --root.\n");exit(2);
}
require $root.'/src/bootstrap.php';
if (!is_dir($runtime)&&!mkdir($runtime,0700,true)) throw new RuntimeException('Fixture directory failed');
mkdir($runtime.'/media',0700,true);
$db=Gallery\Database::open($runtime);
$id=static fn(string $s):string=>substr(hash('sha256','synthetic-ux12-'.$s),0,20);
$viewer=$id('viewer');$other=$id('other');$password='Ux12-browser-fixture-2026!';$albumPassword='Ux12-album-fixture-2026!';
$stamp='2026-11-12T00:00:00Z';
$user=$db->prepare('INSERT INTO users(id,username,email,password_hash,created_at,display_name,bio,email_verified)VALUES(?,?,?,?,?,?,?,1)');
$hash=password_hash($password,PASSWORD_DEFAULT);
$user->execute([$viewer,'ux12_viewer','ux12-viewer@example.invalid',$hash,$stamp,'拾光旅人','记录旅途中的微光，也收藏值得回望的日常。']);
$user->execute([$other,'ux12_other','ux12-other@example.invalid',$hash,$stamp,'远山来信','仅用于权限回归的合成用户。']);
$topics=['山野漫游','城市片刻','海岸与风','林间拾光','建筑留白','慢游日记','秋日来信','光影习作','周末出走','灵感收藏','远方的路'];
$desc=['沿着山脊与林间的小径，收藏值得停下来的风景。','在平常的日子里，发现色彩、线条与柔和的光。','一次次出发，把路上遇见的片刻认真保存。'];
$albums=[];
$insertAlbum=$db->prepare('INSERT INTO albums(id,user_id,title,description,visibility,created_at,updated_at,parent_id,password_hash)VALUES(?,?,?,?,?,?,?,?,?)');
for($n=0;$n<55;$n++){
 $aid=$id('album-'.$n);$albums[]=$aid;
 $insertAlbum->execute([$aid,$n>=52?$other:$viewer,$n===0?'山野漫游 · 光影手记':$topics[$n%count($topics)].' · '.sprintf('%02d',$n+1),$desc[$n%3],$n===52?'private':'public',$stamp,$stamp,$n===54?$albums[53]:null,$n===53?password_hash($albumPassword,PASSWORD_DEFAULT):null]);
}
$brand=false;
$assets=[];
$sizes=[[1600,1066],[1200,1600],[1800,1000],[1400,1400],[1800,1200],[1000,1600],[1920,1080],[1300,1700],[1600,1200],[1200,1200]];
foreach(range(0,19)as$n){
 [$w,$h]=$sizes[$n%count($sizes)];$canvas=imagecreatetruecolor($w,$h);
 if($brand&&$n%3!==2){
  $bw=imagesx($brand);$bh=imagesy($brand);$scale=max($w/$bw,$h/$bh);$cropW=(int)($w/$scale);$cropH=(int)($h/$scale);
  $x=(int)(($bw-$cropW)*($n%5)/4);$y=(int)(($bh-$cropH)*($n%4)/3);
  imagecopyresampled($canvas,$brand,0,0,$x,$y,$w,$h,$cropW,$cropH);
  if($n>=10){imagefilter($canvas,IMG_FILTER_COLORIZE,($n%4)*6,($n%3)*4,0);}
 }else{
  $palettes=[[30,72,90],[190,126,87],[105,139,112],[99,111,147],[203,162,119],[43,101,113]];$p=$palettes[$n%6];
  for($y=0;$y<$h;$y++){$t=$y/max(1,$h-1);$c=imagecolorallocate($canvas,(int)min(255,$p[0]+70*$t),(int)min(255,$p[1]+60*$t),(int)min(255,$p[2]+40*$t));imageline($canvas,0,$y,$w,$y,$c);}
  $sun=imagecolorallocatealpha($canvas,255,228,179,20);imagefilledellipse($canvas,(int)($w*.72),(int)($h*.24),(int)($w*.3),(int)($w*.3),$sun);
  for($layer=0;$layer<5;$layer++){$c=imagecolorallocatealpha($canvas,15+$layer*12,44+$layer*12,57+$layer*13,10);$points=[0,$h,(int)($w*.0),(int)($h*(.55+$layer*.06)),(int)($w*.25),(int)($h*(.42+$layer*.07)),(int)($w*.48),(int)($h*(.62+$layer*.05)),(int)($w*.78),(int)($h*(.40+$layer*.07)),$w,(int)($h*(.52+$layer*.08)),$w,$h];imagefilledpolygon($canvas,$points,$c);}
 }
 $stem='2026/11/12/'.$id('asset-'.$n);$paths=[];
 foreach(['original'=>[$w,$h,''],'medium'=>[1024,(int)round($h*1024/$w),'.md'],'thumb'=>[420,(int)round($h*420/$w),'.th']]as$kind=>[$dw,$dh,$suffix]){
  $path=$stem.$suffix.'.jpg';$target=$runtime.'/media/'.$path;if(!is_dir(dirname($target)))mkdir(dirname($target),0700,true);
  $resized=imagecreatetruecolor($dw,$dh);imagecopyresampled($resized,$canvas,0,0,0,0,$dw,$dh,$w,$h);imagejpeg($resized,$target,$kind==='original'?88:80);imagedestroy($resized);chmod($target,0600);$paths[$kind]=$path;
 }
 $assets[]=$paths+['width'=>$w,'height'=>$h,'size'=>filesize($runtime.'/media/'.$paths['original']),'sha256'=>hash_file('sha256',$runtime.'/media/'.$paths['original'])];imagedestroy($canvas);
}
if($brand)imagedestroy($brand);
$stmt=$db->prepare('INSERT INTO images(id,user_id,album_id,title,description,filename,mime,extension,width,height,size,sha256,visibility,original_path,thumb_path,medium_path,created_at,updated_at,expires_at,sensitive,moderation_status)VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
$names=['清晨的山谷','雨后森林','海风经过的地方','城市的另一面','向着光走','山间的呼吸','日落之前','穿过林梢的微光','远处有海','旅行中的片刻','走过秋天','窗外的风景','流动的线条','慢下来的日常','留一段空白','回望来时的路'];
$first=null;$privateImage=null;$expiredImage=null;$passwordImage=null;
$db->beginTransaction();
for($i=0;$i<$count;$i++){
 $imageId=$id('image-'.$i);$a=$assets[$i%20];$albumIndex=$i<min(2200,(int)($count/3))?0:1+(($i-min(2200,(int)($count/3)))%54);$date=gmdate('Y-m-d\TH:i:s\Z',strtotime($stamp)-$i*37);
 $vis=$i>=50&&$i%47===0?'private':'public';$expires=$i>0&&$i%997===0?'2020-01-01T00:00:00Z':null;$moderation=$i>50&&$i%113===0?'pending':'approved';
 $stmt->execute([$imageId,$albumIndex>=52?$other:$viewer,$albums[$albumIndex],$names[$i%count($names)].' · '.sprintf('%04d',$i+1),'用镜头记录普通日子里的光影与颜色。','journey-'.sprintf('%05d',$i+1).'.jpg','image/jpeg','jpg',$a['width'],$a['height'],$a['size'],$a['sha256'],$vis,$a['original'],$a['thumb'],$a['medium'],$date,$date,$expires,(int)($i>100&&$i%157===0),$moderation]);
 $first??=$imageId;if($vis==='private'&&$albumIndex<52)$privateImage??=$imageId;if($expires)$expiredImage??=$imageId;if($albumIndex===53)$passwordImage??=$imageId;
}
foreach($albums as$aid){$q=$db->prepare('SELECT id FROM images WHERE album_id=? ORDER BY created_at DESC LIMIT 1');$q->execute([$aid]);$cover=$q->fetchColumn();if($cover){$q=$db->prepare('UPDATE albums SET cover_image_id=? WHERE id=?');$q->execute([$cover,$aid]);}}
$db->commit();
\Gallery\SearchIndex::rebuild($db);
$db->exec('ANALYZE');$db->exec('PRAGMA wal_checkpoint(TRUNCATE)');
$fixture=['format'=>'ux12-synthetic-fixture-v1','synthetic_only'=>true,'runtime'=>$runtime,'username'=>'ux12_viewer','password'=>$password,'album_password'=>$albumPassword,'user_id'=>$viewer,'other_user_id'=>$other,'primary_album_id'=>$albums[0],'private_album_id'=>$albums[52],'password_album_id'=>$albums[53],'nested_locked_album_id'=>$albums[54],'image_id'=>$first,'private_image_id'=>$privateImage,'expired_image_id'=>$expiredImage,'password_image_id'=>$passwordImage,'images'=>$count,'albums'=>55,'asset_files'=>60,'shared_fixture_assets_do_not_delete'=>true];
file_put_contents($runtime.'/fixture.json',json_encode($fixture,JSON_PRETTY_PRINT|JSON_UNESCAPED_UNICODE|JSON_THROW_ON_ERROR)."\n");chmod($runtime.'/fixture.json',0600);
echo json_encode(['ok'=>true,'synthetic_only'=>true,'images'=>$count,'albums'=>55,'asset_files'=>60,'fixture_file'=>$runtime.'/fixture.json','database_integrity'=>$db->query('PRAGMA integrity_check')->fetchColumn()],JSON_THROW_ON_ERROR)."\n";
