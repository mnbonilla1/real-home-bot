require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');
const session = require('express-session');
const bcrypt = require('bcryptjs');

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN || '';
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID || '';
const VERIFY_TOKEN = process.env.VERIFY_TOKEN || 'realhome_verify_2026';
const API_VERSION = process.env.WHATSAPP_API_VERSION || 'v21.0';
const SESSION_SECRET = process.env.SESSION_SECRET || 'realhome-secret-cambiar';

// DB - node:sqlite (sin compilar, no necesita Python)
try{ fs.mkdirSync(path.join(__dirname, 'data'), {recursive:true}); }catch(e){}
const db = new DatabaseSync(path.join(__dirname, 'data', 'realhome.db'));
try{ db.exec('PRAGMA journal_mode = WAL;'); }catch(e){}
db.exec(`
CREATE TABLE IF NOT EXISTS conversations (phone TEXT PRIMARY KEY, name TEXT, state TEXT DEFAULT 'inicio', data TEXT DEFAULT '{}', handoff INTEGER DEFAULT 0, assigned_to TEXT, last_message TEXT, last_incoming TEXT, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, direction TEXT, text TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS leads (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, phone TEXT, budget TEXT, interest TEXT, status TEXT DEFAULT 'nuevo', assigned_to TEXT, source TEXT DEFAULT 'whatsapp-bot', created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE, password_hash TEXT, role TEXT DEFAULT 'asesor', nombre TEXT);
`);
function seedUser(username, plain, role, nombre){
  const exists = db.prepare('SELECT * FROM users WHERE username=?').get(username);
  if(!exists && plain){
    const hash = bcrypt.hashSync(plain, 10);
    db.prepare('INSERT INTO users (username, password_hash, role, nombre) VALUES (?,?,?,?)').run(username, hash, role, nombre);
  }
}
seedUser(process.env.ADMIN_USER || 'admin', process.env.ADMIN_PASS || 'RealHome2026!', 'admin', 'Administrador');
seedUser(process.env.ASESOR_USER || 'asesor1', process.env.ASESOR_PASS || 'Asesor2026!', 'asesor', 'Asesor 1');

const CATALOG_PATH = path.join(__dirname, 'data', 'catalog.json');
function loadCatalog(){ try{ return JSON.parse(fs.readFileSync(CATALOG_PATH,'utf8')); }catch(e){ return {urbanizaciones:[], faqs:[]}; } }
function saveCatalog(data){ fs.writeFileSync(CATALOG_PATH, JSON.stringify(data,null,2), 'utf8'); }

app.use(session({ secret: SESSION_SECRET, resave:false, saveUninitialized:false, cookie:{ maxAge:1000*60*60*12, httpOnly:true, sameSite:'lax' } }));
function requireAuth(req,res,next){ if(req.session && req.session.user) return next(); return res.status(401).json({error:'No autenticado'}); }
function requireAdmin(req,res,next){ if(req.session?.user?.role==='admin') return next(); return res.status(403).json({error:'Solo admin'}); }

// ===== WHATSAPP SEND - TEXTO + BOTONES + LISTA =====
async function sendWhatsApp(to, payload){
  if(!WHATSAPP_TOKEN || !PHONE_NUMBER_ID){ console.log('[BOT] Sin token, no enviado a', to); return false; }
  try{
    const res = await fetch(`https://graph.facebook.com/${API_VERSION}/${PHONE_NUMBER_ID}/messages`, {
      method:'POST',
      headers:{ 'Authorization':`Bearer ${WHATSAPP_TOKEN}`, 'Content-Type':'application/json' },
      body: JSON.stringify({ messaging_product:'whatsapp', recipient_type:'individual', to, ...payload })
    });
    const data = await res.json().catch(()=>({}));
    if(!res.ok) console.error('[WHATSAPP ERROR]', data);
    return res.ok;
  }catch(e){ console.error('send error', e); return false; }
}
async function send(to, text){ return sendWhatsApp(to, { type:'text', text:{ body: text.slice(0,4000) } }); }
async function sendBotones(to, bodyText, botones){
  // botones max 3: [{id, title}]
  return sendWhatsApp(to, { type:'interactive', interactive:{ type:'button', body:{ text: bodyText.slice(0,1024) }, action:{ buttons: botones.map(b=>({ type:'reply', reply:{ id:b.id, title:b.title.slice(0,20) } })) } } });
}
async function sendLista(to, bodyText, botonTexto, secciones){
  return sendWhatsApp(to, { type:'interactive', interactive:{ type:'list', body:{ text: bodyText.slice(0,1024) }, footer:{ text:'REAL HOME S.R.L. 🏡' }, action:{ button: botonTexto, sections: secciones } } });
}
async function sendMenuPrincipal(to){
  return sendLista(to, '¿Qué quieres hacer? Elige una opción 👇', 'Ver opciones', [{ title:'REAL HOME S.R.L.', rows:[
    { id:'ver_terrenos', title:'🏡 Ver terrenos', description:'Achica Arriba, Achocalla y Llojeta' },
    { id:'ver_precios', title:'💰 Ver precios', description:'Precios, superficies y ubicaciones' },
    { id:'hablar_asesor', title:'👨‍💼 Hablar con asesor', description:'Te deriva con una persona' },
    { id:'faqs', title:'❓ Preguntas frecuentes', description:'Papeles, cuotas, visitas' }
  ]}]);
}
async function sendMenuZonas(to){
  return sendLista(to, '¿Qué zona te interesa? Elige una 👇', 'Ver zonas', [{ title:'Zonas', rows:[
    { id:'zona_achica', title:'Achica Arriba', description:'Valle Real y Santa Teresa' },
    { id:'zona_achocalla', title:'Achocalla', description:'3 lotes disponibles' },
    { id:'zona_llojeta', title:'Llojeta', description:'1 lote disponible' },
    { id:'ver_todos', title:'Ver todos', description:'Todas las zonas' }
  ]}]);
}

function saveMessage(phone, direction, text){
  db.prepare('INSERT INTO messages (phone, direction, text) VALUES (?,?,?)').run(phone, direction, text);
  db.prepare('UPDATE conversations SET last_message=?, updated_at=CURRENT_TIMESTAMP WHERE phone=?').run(text, phone);
}
function getOrCreateConv(phone){
  let c = db.prepare('SELECT * FROM conversations WHERE phone=?').get(phone);
  if(!c){ db.prepare('INSERT INTO conversations (phone, state, data) VALUES (?,?,?)').run(phone, 'inicio', '{}'); c = db.prepare('SELECT * FROM conversations WHERE phone=?').get(phone); }
  return c;
}
function setConv(phone, obj){
  const cur = getOrCreateConv(phone);
  let data = {};
  try{ data = JSON.parse(cur.data||'{}'); }catch(e){}
  if(obj.data) data = {...data, ...obj.data};
  db.prepare('UPDATE conversations SET name=?, state=?, data=?, handoff=?, updated_at=CURRENT_TIMESTAMP WHERE phone=?').run(obj.name||cur.name||null, obj.state||cur.state, JSON.stringify(data), obj.handoff!==undefined?obj.handoff:cur.handoff, phone);
}
function fmtBs(n){ if(n==null||n==='') return '-'; return 'Bs. '+Number(n).toLocaleString('en-US'); }
function fmtUsd(n){ if(n==null||n==='') return '-'; return '$us. '+Number(n).toLocaleString('en-US'); }
function formatLoteLine(lote){
  if(lote.precio_usd){
    let s = `• *${lote.id}* | ${lote.superficie} | ${fmtUsd(lote.precio_usd)} = ${fmtBs(lote.precio_bs)} | Al contado`;
    if(lote.cuota_inicial_usd) s += ` | Inicial semicontado ${fmtUsd(lote.cuota_inicial_usd)} | ${lote.tiempo_meses} mes`;
    return s;
  }
  let s = `• *Mz ${lote.mzno} Lote ${lote.lote}* - ${lote.ubicacion} | ${lote.superficie} | Contado ${fmtBs(lote.precio_contado_bs)}`;
  if(lote.precio_plazos_bs) s += ` | Plazos ${fmtBs(lote.precio_plazos_bs)} | ${lote.tiempo_meses} meses | Inicial ${fmtBs(lote.cuota_inicial_bs)} | Mensual ${fmtBs(lote.mensualidad_bs)}`;
  else s += ` | ${lote.tiempo_meses} meses | Inicial ${fmtBs(lote.cuota_inicial_bs)}`;
  return s;
}
function menuText(){ return `¿Qué quieres hacer? Elige una opción 👇`; }

async function botReply(phone, textRaw){
  const catalog = loadCatalog();
  const text = (textRaw||'').toLowerCase().trim();
  const conv = getOrCreateConv(phone);
  let data = {};
  try{ data = JSON.parse(conv.data||'{}'); }catch(e){}
  const state = conv.state || 'inicio';
  const sendAndSave = async (msg) => { await send(phone, msg); saveMessage(phone,'out',msg); };

  // Si está con asesor, no responde el bot, salvo que pida MENU
  if(conv.handoff===1){
    if(['menu','menú','inicio'].includes(text)){
      setConv(phone,{state:'menu', handoff:0});
      await send(phone, `Volviste al asistente 👋`);
      await sendMenuPrincipal(phone);
      return;
    }
    return;
  }

  // Estados de registro
  if(state==='pedir_nombre'){
    const nombre = textRaw.trim();
    setConv(phone,{state:'pedir_presupuesto', name:nombre, data:{...data, nombre}});
    await sendAndSave(`Gracias *${nombre}* 🙌\n\n¿Cuánto es tu presupuesto para tu terreno? Por ejemplo: *Bs. 50.000* o *$us. 10.000*`);
    return;
  }
  if(state==='pedir_presupuesto'){
    const presupuesto = textRaw.trim();
    setConv(phone,{state:'pedir_telefono', data:{...data, presupuesto}});
    await send(phone, `Gracias 🙌\n\n¿Confirmas que este número de WhatsApp (+${phone}) es el mejor para que te contacte el asesor?`);
    await sendBotones(phone, '¿Este número es para contactarte?', [{id:'si_confirmar', title:'✅ Sí, es este'}, {id:'otro_numero', title:'📞 Otro número'}]);
    return;
  }
  if(state==='pedir_telefono'){
    const nombre = conv.name || data.nombre || 'Cliente';
    const presupuesto = data.presupuesto || '';
    const interes = data.interes || data.motivo || 'General';
    let telefonoFinal = phone;
    const t = text.toLowerCase();
    if(t!=='si' && t!=='sí' && t!=='si, es este' && t!=='✅ sí, es este' && t!=='si confirmar'){
      const digits = textRaw.replace(/[^0-9+]/g,'');
      if(digits.length>=7) telefonoFinal = digits;
    }
    const existing = db.prepare('SELECT * FROM leads WHERE phone=? ORDER BY id DESC').get(phone);
    if(!existing || existing.status==='vendido'){
      db.prepare('INSERT INTO leads (name, phone, budget, interest, status) VALUES (?,?,?,?,?)').run(nombre, telefonoFinal, presupuesto, interes, 'nuevo');
    } else {
      db.prepare('UPDATE leads SET name=?, budget=?, interest=?, phone=?, updated_at=CURRENT_TIMESTAMP WHERE id=?').run(nombre, presupuesto, interes, telefonoFinal, existing.id);
    }
    db.prepare('UPDATE conversations SET name=? WHERE phone=?').run(nombre, phone);
    await sendAndSave(`¡Listo *${nombre}*! ✅\n\nRegistré tu interés en *${interes}*\nPresupuesto: *${presupuesto}*\nTeléfono: *${telefonoFinal}*\n\nUn asesor comercial de *REAL HOME S.R.L.* te contactará pronto para enviarte ubicación, precios y coordinar visita.`);
    await sendBotones(phone, '¿Quieres que te derive YA con un asesor?', [{id:'hablar_asesor', title:'👨‍💼 Sí, con asesor'}, {id:'ver_terrenos', title:'🏡 Ver terrenos'}]);
    setConv(phone,{state:'lead_registrado', data:{...data, presupuesto, telefono: telefonoFinal}});
    return;
  }

  // Comandos globales
  if(['menu','menú','inicio','hola','buenas','buenos dias','buenas tardes','0'].includes(text) || text.includes('hola')){
    await send(phone, `Hola 👋 Bienvenido/a a *REAL HOME S.R.L.* 🏡\n\n${catalog.mensaje_bienvenida||''}\n\nTenemos *19 lotes disponibles* en Achica Arriba, Achocalla y Llojeta.`);
    await sendMenuPrincipal(phone);
    setConv(phone,{state:'menu'}); return;
  }
  if(text.includes('asesor') || text==='3' || text.includes('hablar con') || text.includes('hablar_asesor')){
    await sendAndSave(`Perfecto 👨‍💼 Te derivo con un asesor comercial de *REAL HOME S.R.L.*\n\nPara ayudarte mejor, dime tu *nombre completo* por favor.`);
    setConv(phone,{state:'pedir_nombre', data:{...data, motivo:'Hablar con asesor'}}); return;
  }
  if(text.includes('precio') || text==='2' || text.includes('ver_precios')){
    let msg = `💰 *LISTA DE PRECIOS - REAL HOME S.R.L.*\n_Precios actualizados_\n\n`;
    for(const u of catalog.urbanizaciones||[]){
      msg += `*${u.nombre} - ${u.zona}*\n`;
      for(const l of u.lotes||[]){ msg += formatLoteLine(l)+`\n`; }
      msg += `\n`;
    }
    msg += `📌 Achica Arriba: Contrato solo en Bs., mensualidades fijas sin variaciones.\n📌 Achocalla/Llojeta: Oferta en dólar con equivalente en Bs. al tipo de cambio Bs. 7.-, al contado.\n\n¿Te interesa alguno? Escribe *ASESOR* y te derivo.`;
    await sendAndSave(msg);
    await sendMenuZonas(phone);
    return;
  }
  if(text.includes('terreno') || text==='1' || text.includes('ver_terrenos') || text.includes('ver todos') || text.includes('ver_todos') || text.includes('disponible')){
    let msg = `🏡 *TERRENOS DISPONIBLES - REAL HOME S.R.L.*\n\n`;
    for(const u of catalog.urbanizaciones||[]){
      msg += `*${u.nombre} - ${u.zona}* (${u.lotes.length} lotes)\n${u.descripcion||''}\n\n`;
    }
    msg += `Elige una zona para ver precios y superficies 👇`;
    await sendAndSave(msg);
    await sendMenuZonas(phone);
    return;
  }
  if(text.includes('achica') || text.includes('valle real') || text.includes('santa teresa') || text.includes('zona_achica')){
    let msg = `🏡 *ACHICA ARRIBA - VALLE REAL Y SANTA TERESA*\n\n`;
    for(const u of (catalog.urbanizaciones||[]).filter(x=>x.zona==='Achica Arriba')){
      msg += `*${u.nombre}*\n`;
      for(const l of u.lotes) msg += formatLoteLine(l)+`\n`;
      msg += `\n`;
    }
    msg += `¿Te interesa alguno? Escribe *ASESOR* para que te contacte un asesor.`;
    await sendAndSave(msg);
    await sendBotones(phone, '¿Quieres hablar con un asesor o ver otra zona?', [{id:'hablar_asesor', title:'👨‍💼 Asesor'}, {id:'zona_achocalla', title:'Achocalla'}, {id:'zona_llojeta', title:'Llojeta'}]);
    setConv(phone,{data:{...data, interes:'Achica Arriba'}});
    return;
  }
  if(text.includes('achocalla') || text.includes('zona_achocalla')){
    const u = (catalog.urbanizaciones||[]).find(x=>x.nombre==='ACHOCALLA');
    let msg = `🏡 *ACHOCALLA*\n\n`;
    if(u) for(const l of u.lotes) msg += formatLoteLine(l)+`\n`;
    msg += `\nNota: Oferta en dólar con equivalente en Bs. al tipo de cambio Bs. 7.-, lotes al contado.`;
    await sendAndSave(msg);
    await sendBotones(phone, '¿Quieres hablar con un asesor?', [{id:'hablar_asesor', title:'👨‍💼 Asesor'}, {id:'zona_achica', title:'Achica Arriba'}, {id:'zona_llojeta', title:'Llojeta'}]);
    setConv(phone,{data:{...data, interes:'Achocalla'}});
    return;
  }
  if(text.includes('llojeta') || text.includes('zona_llojeta')){
    const u = (catalog.urbanizaciones||[]).find(x=>x.nombre==='LLOJETA');
    let msg = `🏡 *LLOJETA*\n\n`;
    if(u) for(const l of u.lotes) msg += formatLoteLine(l)+`\n`;
    msg += `\nNota: Oferta en dólar con equivalente en Bs. al tipo de cambio Bs. 7.-, lote al contado.`;
    await sendAndSave(msg);
    await sendBotones(phone, '¿Quieres hablar con un asesor?', [{id:'hablar_asesor', title:'👨‍💼 Asesor'}, {id:'zona_achica', title:'Achica Arriba'}, {id:'zona_achocalla', title:'Achocalla'}]);
    setConv(phone,{data:{...data, interes:'Llojeta'}});
    return;
  }
  if(text.includes('pregunta') || text.includes('faq') || text==='4' || text.includes('frecuente')){
    let msg = `❓ *PREGUNTAS FRECUENTES - REAL HOME S.R.L.*\n\n`;
    for(const f of catalog.faqs||[]){ msg += `*${f.pregunta}*\n${f.respuesta}\n\n`; }
    msg += `¿Quieres hablar con un asesor? Escribe *ASESOR*`;
    await sendAndSave(msg);
    await sendBotones(phone, '¿Te ayudo con algo más?', [{id:'hablar_asesor', title:'👨‍💼 Asesor'}, {id:'ver_terrenos', title:'🏡 Ver terrenos'}, {id:'ver_precios', title:'💰 Ver precios'}]);
    return;
  }
  if(text.includes('visita') || text.includes('ver terreno') || text.includes('ubicacion') || text.includes('ubicación') || text.includes('donde')){
    await sendAndSave(`¡Claro! Coordinamos visita con un asesor 👨‍💼\n\nDime tu *nombre completo* para registrarte y un asesor te contacta para coordinar día y ubicación exacta.`);
    setConv(phone,{state:'pedir_nombre', data:{...data, motivo:'Visita'}}); return;
  }
  // Fallback
  await send(phone, `No te entendí del todo 🙏 ¿Me ayudas eligiendo una opción?`);
  await sendMenuPrincipal(phone);
}

// ===== WEBHOOK =====
app.get('/webhook', (req,res)=>{
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if(mode==='subscribe' && token===VERIFY_TOKEN){ console.log('Webhook verificado OK'); return res.status(200).send(challenge); }
  return res.sendStatus(403);
});
app.post('/webhook', async (req,res)=>{
  res.sendStatus(200);
  try{
    const body = req.body;
    if(body.object!=='whatsapp_business_account') return;
    for(const entry of body.entry||[]){
      for(const change of entry.changes||[]){
        const value = change.value||{};
        for(const msg of value.messages||[]){
          const from = msg.from;
          getOrCreateConv(from);
          if(msg.type==='text'){
            const text = msg.text?.body||'';
            console.log('IN', from, text);
            saveMessage(from,'in',text);
            await botReply(from, text);
          } else if(msg.type==='interactive'){
            let textRaw = '';
            let rawId = '';
            if(msg.interactive?.button_reply){ textRaw = msg.interactive.button_reply.title||''; rawId = msg.interactive.button_reply.id||''; }
            else if(msg.interactive?.list_reply){ textRaw = msg.interactive.list_reply.title||''; rawId = msg.interactive.list_reply.id||''; }
            const idMap = {'ver_terrenos':'ver terrenos','ver_precios':'ver precios','hablar_asesor':'asesor','faqs':'preguntas frecuentes','zona_achica':'Achica Arriba','zona_achocalla':'Achocalla','zona_llojeta':'Llojeta','ver_todos':'ver terrenos','si_confirmar':'si','otro_numero':'otro numero'};
            if(idMap[rawId]) textRaw = idMap[rawId];
            console.log('IN INTERACTIVE', from, rawId, textRaw);
            saveMessage(from,'in',textRaw);
            await botReply(from, textRaw);
          } else {
            getOrCreateConv(from);
            saveMessage(from,'in',`[${msg.type||'mensaje'}]`);
            await send(from, `Gracias por tu mensaje 🙌 Por ahora solo puedo leer texto y botones. ¿Me dices qué terreno te interesa? *Valle Real*, *Santa Teresa*, *Achocalla* o *Llojeta*`);
          }
        }
      }
    }
  }catch(e){ console.error('Webhook error', e); }
});

app.get('/', (req,res)=> res.send(`<h2>REAL HOME S.R.L. 🏡 - Bot activo ✅</h2><p>Webhook: <b>/webhook</b></p><p>Panel: <a href="/panel">/panel</a></p><p>Si ves esto, el servidor está corriendo.</p>`));
app.get('/panel', (req,res)=> res.sendFile(path.join(__dirname,'public','panel.html')));

// ===== PANEL API =====
app.post('/api/login', (req,res)=>{
  const {username, password} = req.body||{};
  const user = db.prepare('SELECT * FROM users WHERE username=?').get(username);
  if(!user || !bcrypt.compareSync(password||'', user.password_hash)) return res.status(401).json({error:'Usuario o contraseña incorrectos'});
  req.session.user = {id:user.id, username:user.username, role:user.role, nombre:user.nombre};
  res.json({ok:true, user:req.session.user});
});
app.post('/api/logout', (req,res)=>{ req.session.destroy(()=>res.json({ok:true})); });
app.get('/api/me', (req,res)=>{ res.json({user: req.session.user||null}); });
app.get('/api/stats', requireAuth, (req,res)=>{
  const today = db.prepare("SELECT COUNT(*) c FROM messages WHERE date(created_at)=date('now')").get().c;
  const leadsHoy = db.prepare("SELECT COUNT(*) c FROM leads WHERE date(created_at)=date('now')").get().c;
  const totalLeads = db.prepare("SELECT COUNT(*) c FROM leads").get().c;
  const handoff = db.prepare("SELECT COUNT(*) c FROM conversations WHERE handoff=1").get().c;
  const byInterest = db.prepare("SELECT interest, COUNT(*) c FROM leads GROUP BY interest ORDER BY c DESC").all();
  const byStatus = db.prepare("SELECT status, COUNT(*) c FROM leads GROUP BY status").all();
  res.json({mensajesHoy:today, leadsHoy, totalLeads, derivados:handoff, byInterest, byStatus});
});
app.get('/api/conversations', requireAuth, (req,res)=>{
  const rows = db.prepare('SELECT * FROM conversations ORDER BY updated_at DESC').all();
  res.json(rows);
});
app.get('/api/conversations/:phone/messages', requireAuth, (req,res)=>{
  const conv = db.prepare('SELECT * FROM conversations WHERE phone=?').get(req.params.phone);
  const messages = db.prepare('SELECT * FROM messages WHERE phone=? ORDER BY created_at ASC').all(req.params.phone);
  res.json({conv, messages});
});
app.post('/api/conversations/:phone/reply', requireAuth, async (req,res)=>{
  const {text} = req.body||{};
  const phone = req.params.phone;
  await send(phone, text||'');
  saveMessage(phone,'out',text||'');
  res.json({ok:true});
});
app.post('/api/conversations/:phone/take', requireAuth, (req,res)=>{
  const phone = req.params.phone;
  db.prepare('UPDATE conversations SET handoff=1, assigned_to=? WHERE phone=?').run(req.session.user.username, phone);
  try{ db.prepare('INSERT INTO messages (phone, direction, text) VALUES (?,?,?)').run(phone,'system','👨‍💼 '+(req.session.user.nombre||req.session.user.username)+' tomó el control desde el panel. El asistente está en pausa.'); }catch(e){}
  res.json({ok:true});
});
app.post('/api/conversations/:phone/return-to-bot', requireAuth, async (req,res)=>{
  const phone = req.params.phone;
  db.prepare('UPDATE conversations SET handoff=0, state=? WHERE phone=?').run('menu', phone);
  try{
    const msg = 'Gracias por tu paciencia 🙏 Vuelvo a atenderte yo, el asistente de *REAL HOME S.R.L.* 🏡';
    await send(phone, msg);
    try{ saveMessage(phone,'out', msg); }catch(e){}
    await sendMenuPrincipal(phone);
  }catch(e){ console.error('return-to-bot error', e); }
  res.json({ok:true});
});
// BORRAR CHAT - ESTO FALTABA Y POR ESO DABA 404
app.delete('/api/conversations/:phone', requireAuth, (req,res)=>{
  const phone = req.params.phone;
  try{ db.prepare('DELETE FROM messages WHERE phone=?').run(phone); }catch(e){}
  try{ db.prepare('DELETE FROM conversations WHERE phone=?').run(phone); }catch(e){}
  res.json({ok:true});
});
app.delete('/api/conversations/:phone/messages', requireAuth, (req,res)=>{
  const phone = req.params.phone;
  try{ db.prepare('DELETE FROM messages WHERE phone=?').run(phone); }catch(e){}
  try{ db.prepare("UPDATE conversations SET last_message='', updated_at=CURRENT_TIMESTAMP WHERE phone=?").run(phone); }catch(e){}
  res.json({ok:true});
});
app.get('/api/leads', requireAuth, (req,res)=>{
  const rows = db.prepare('SELECT * FROM leads ORDER BY created_at DESC').all();
  res.json(rows);
});
app.post('/api/leads/:id/status', requireAuth, (req,res)=>{
  db.prepare('UPDATE leads SET status=?, updated_at=CURRENT_TIMESTAMP WHERE id=?').run(req.body.status, req.params.id);
  res.json({ok:true});
});
app.get('/api/leads/export', requireAuth, (req,res)=>{
  const rows = db.prepare('SELECT * FROM leads ORDER BY created_at DESC').all();
  let csv = 'Nombre,Telefono,Presupuesto,Interes,Estado,Fecha\n';
  for(const r of rows) csv += `"${(r.name||'').replace(/"/g,'') }","${r.phone}","${(r.budget||'').replace(/"/g,'')}","${(r.interest||'').replace(/"/g,'')}","${r.status}","${r.created_at}"\n`;
  res.setHeader('Content-Type','text/csv'); res.setHeader('Content-Disposition','attachment; filename=clientes-real-home.csv'); res.send(csv);
});
app.get('/api/catalog', requireAuth, (req,res)=>{ res.json(loadCatalog()); });
app.post('/api/catalog', requireAdmin, (req,res)=>{ saveCatalog(req.body); res.json({ok:true}); });
app.get('/api/users', requireAuth, (req,res)=>{
  if(req.session.user.role!=='admin') return res.status(403).json({error:'Solo admin'});
  res.json(db.prepare('SELECT id, username, role, nombre FROM users').all());
});
app.post('/api/users', requireAdmin, (req,res)=>{
  const {username, password, role, nombre} = req.body||{};
  if(!username||!password) return res.status(400).json({error:'Falta usuario o contraseña'});
  const hash = bcrypt.hashSync(password,10);
  try{ db.prepare('INSERT INTO users (username, password_hash, role, nombre) VALUES (?,?,?,?)').run(username, hash, role||'asesor', nombre||''); res.json({ok:true}); }
  catch(e){ res.status(400).json({error:'Ese usuario ya existe'}); }
});

app.listen(PORT, '0.0.0.0', ()=>{ console.log(`REAL HOME Bot corriendo en puerto ${PORT}`); console.log(`Panel: http://localhost:${PORT}/panel`); console.log(`Webhook: http://localhost:${PORT}/webhook`); });
