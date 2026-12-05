// Script for oauth-callback.html. A file rather than inline so neither that
// page's own policy nor the app-wide one has to allow 'unsafe-inline'.
(function(){
  var q = new URLSearchParams(location.search);
  var payload = {
    type:  'mindspark-oauth-pkce',
    code:  q.get('code'),
    state: q.get('state'),
    error: q.get('error_description') || q.get('error')
  };
  // The opener is this same origin (the app served alongside this file), so the
  // target origin is pinned rather than '*' - nothing else can read the code.
  if(window.opener){
    try{ window.opener.postMessage(payload, location.origin); window.close(); return; }catch(e){}
  }
  var msg = document.getElementById('msg');
  if(payload.error){
    msg.textContent = 'Sign-in failed: ';
    var code = document.createElement('code'); code.textContent = String(payload.error);
    msg.appendChild(code);
    msg.appendChild(document.createTextNode('. You can close this window.'));
  } else {
    msg.textContent = 'This page is the OAuth callback for MindSpark. Open it from the app’s sign-in screen rather than directly.';
  }
})();
