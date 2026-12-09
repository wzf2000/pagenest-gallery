<?php
declare(strict_types=1);
require dirname(__DIR__) . '/src/bootstrap.php';
use Gallery\Storage\ObjectClient;
$report=['ok'=>false,'synthetic_only'=>true];
try{
 $profile=json_decode(stream_get_contents(STDIN,65536),true,16,JSON_THROW_ON_ERROR);
 $profile['prefix']='codex-gallery-test/'.bin2hex(random_bytes(12));
 $profile['path_style']=false;$profile['allow_http_loopback']=false;
 $key=gmdate('Y/m/d').'/'.bin2hex(random_bytes(10)).'.png';
 $report['test_prefix']=$profile['prefix'];$report['owned_key']=$key;
 $body=base64_decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQ0AAAAASUVORK5CYII=');
 $request=function(string $method,bool $anonymous=false)use($profile,$key,$body):array{
  $extra=$method==='PUT'?['content-md5'=>base64_encode(md5($body,true)),'x-oss-object-acl'=>'private']:[];
  $signed=ObjectClient::signedRequest($profile,$method,$key,hash('sha256',$method==='PUT'?$body:''),$method==='PUT'?'image/png':'',null,$extra);
  $curl=curl_init($signed['url']);$headers=[];if(!$anonymous)foreach($signed['headers']as$name=>$value)$headers[]=$name.': '.$value;
  $headers[]='Expect:';$response='';
  curl_setopt_array($curl,[CURLOPT_CUSTOMREQUEST=>$method,CURLOPT_HTTPHEADER=>$headers,CURLOPT_CONNECTTIMEOUT=>10,CURLOPT_TIMEOUT=>40,CURLOPT_FOLLOWLOCATION=>false,CURLOPT_SSL_VERIFYPEER=>true,CURLOPT_SSL_VERIFYHOST=>2,CURLOPT_PROXY=>'',CURLOPT_WRITEFUNCTION=>static function($c,string$data)use(&$response):int{if(strlen($response)+strlen($data)>65536)return 0;$response.=$data;return strlen($data);}]);
  if($method==='HEAD')curl_setopt($curl,CURLOPT_NOBODY,true);
  if($method==='PUT')curl_setopt($curl,CURLOPT_POSTFIELDS,$body);
  curl_exec($curl);$status=(int)curl_getinfo($curl,CURLINFO_RESPONSE_CODE);$errno=curl_errno($curl);curl_close($curl);
  $code=null;if(preg_match('#<Code>([A-Za-z][A-Za-z0-9]{0,99})</Code>#',$response,$m))$code=$m[1];
  return ['status'=>$status,'transport_errno'=>$errno,'provider_code'=>$code];
 };
 $report['put']=$request('PUT');
 if($report['put']['status']>=200&&$report['put']['status']<300){$report['anonymous_head']=$request('HEAD',true);$report['signed_head']=$request('HEAD');}
 $report['delete']=$request('DELETE');$report['after_delete_head']=$request('HEAD');
 $report['owned_objects_removed']=$report['after_delete_head']['status']===404;
 $report['ok']=$report['put']['status']>=200&&$report['put']['status']<300&&($report['anonymous_head']['status']??0)===403&&$report['owned_objects_removed'];
}catch(Throwable){$report['failed']=true;}
$out=dirname(__DIR__,2).'/evidence/validation/phase5/storage';if(!is_dir($out))mkdir($out,0700,true);
file_put_contents($out.'/cloud-diagnostic.json',json_encode($report,JSON_PRETTY_PRINT|JSON_UNESCAPED_SLASHES)."\n");
echo json_encode($report)."\n";
exit($report['ok']?0:1);
