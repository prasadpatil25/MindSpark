// Runs in <head>, before first paint - loaded as a plain blocking script on
// purpose (no defer). It used to be inline in index.html; it moved here so the
// Content-Security-Policy can drop 'unsafe-inline' from script-src, which is
// what stops injected markup from running an on*= handler.
//
// Apply the interface scale before paint (no flash). Saved choice wins;
// otherwise pick a default by viewport size using continuous interpolation
// from 80% (≤1265×570) to 125% (≥2545×1305). Same formula as app.js
// autoScaleForViewport() so the two never disagree.
try{
  var _s=parseFloat(localStorage.getItem('mindspark:uiScale'));
  if(!(_s && _s>=0.5 && _s<=2)){
    var _w=window.innerWidth, _h=window.innerHeight;
    var _minW=1265, _maxW=2545, _minH=570, _maxH=1305;
    var _tw=Math.max(0,Math.min(1,(_w-_minW)/(_maxW-_minW)));
    var _th=Math.max(0,Math.min(1,(_h-_minH)/(_maxH-_minH)));
    _s = 0.8 + Math.min(_tw,_th) * 0.45;
  }
  if(_s && _s!==1){
    document.documentElement.style.zoom=String(_s);
    document.documentElement.style.setProperty('--ui-zoom', String(_s));
  }
  window.__prePaintScale=_s;
}catch(e){}
// The Google Fonts stylesheet (twelve families) is a third-party request in
// <head>. As an ordinary stylesheet it blocked first paint until it arrived,
// which on a slow or filtered connection meant a blank page for seconds, and
// offline until it timed out. index.html loads it as media="print", which the
// browser fetches without waiting on it; it is switched on here once loaded.
// display=swap means text shows in the fallback font until then either way.
try{
  var _gf=document.getElementById('gfonts');
  if(_gf){
    var _on=function(){
      _gf.media='all';
      // app.js re-measures nodes in the look's font once it can load.
      try{ window.dispatchEvent(new Event('ms-fonts-ready')); }catch(e){}
    };
    if(_gf.sheet) _on(); else _gf.addEventListener('load', _on);
  }
}catch(e){}
