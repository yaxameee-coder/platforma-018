const qr = document.getElementById('qr');
const clock = document.getElementById('clock');
async function refresh() {
  try {
    const r = await fetch(location.pathname + '/qr.json');
    if (!r.ok) throw new Error('Havola bekor qilingan. Platformadan qayta oching.');
    const d = await r.json();
    clock.textContent = d.time;
    if (d.svg) qr.innerHTML = d.svg; else throw new Error(d.error);
  } catch (e) {
    qr.textContent = e instanceof TypeError ? 'Platforma bilan aloqa yo\'q.' : e.message;
  }
}
refresh();
setInterval(refresh, 5000);
