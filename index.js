const express = require('express');
const app = express();
app.use(express.json());

const VALID_API_KEY = process.env.API_KEY || "sfmc-edu-mcp-secret-2026";
const SFMC_CLIENT_ID = process.env.SFMC_CLIENT_ID;
const SFMC_CLIENT_SECRET = process.env.SFMC_CLIENT_SECRET;
const SFMC_SUBDOMAIN = process.env.SFMC_SUBDOMAIN;
const SFMC_MID = process.env.SFMC_ACCOUNT_ID || process.env.SFMC_MID;
const SFMC_DE_KEY = process.env.SFMC_DE_KEY || "SFMC_Education_Campaign_Analytics";

const TOOLS_DEFINITION = [
  {
    name: "query_edu_campaign_performance",
    description: "Analiza rendimiento de campañas universitarias por JobID, CampaignName y evolución mensual (Sent, Opens únicos/totales, Clicks, Bounces, tasas) y compara Leads (00Q) vs Contacts (003).",
    inputSchema: {
      type: "object",
      properties: {
        campaign_filter: { type: "string", description: "Prefijo o nombre opcional de campaña (CAP_, ADM_, MAT_, ONB_)" }
      }
    }
  },
  {
    name: "query_edu_digital_body",
    description: "Analiza el digital body a nivel de contacto (ID18): devuelve la cronología de un SubscriberKey concreto o extrae segmentos accionables (indecisos >=4 opens sin clic, fuga entre Open Days y Matrícula, top embajadores).",
    inputSchema: {
      type: "object",
      properties: {
        subscriber_key: { type: "string", description: "ID18 de Salesforce opcional (ej. 00Q... o 003...)" }
      }
    }
  },
  {
    name: "query_edu_temporal_patterns",
    description: "Analiza patrones temporales: día y hora con más envíos, aperturas y clics, tiempos medios de demora (envío->apertura y apertura->clic) y evolución semanal.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "query_edu_fatigue_and_health",
    description: "Evalúa frecuencia media de envíos, top 20 contactos más bombardeados, relación frecuencia-rebote, Health Score (0-100), contactos a limpiar y anomalías de integridad (clics sin apertura, etc.).",
    inputSchema: {
      type: "object",
      properties: {
        top_n: { type: "number", description: "Número de contactos en ranking (por defecto 20)" }
      }
    }
  },
  {
    name: "query_edu_domain_analysis",
    description: "Compara entregabilidad, aperturas, clics y tasa de bounce por dominio de correo (@gmail.com, @hotmail.com, @outlook.com, etc.).",
    inputSchema: { type: "object", properties: {} }
  }
];

async function getSFMCAccessToken() {
  if (!SFMC_CLIENT_ID || !SFMC_CLIENT_SECRET || !SFMC_SUBDOMAIN) {
    throw new Error("Faltan variables de entorno SFMC_CLIENT_ID, SFMC_CLIENT_SECRET o SFMC_SUBDOMAIN.");
  }

  const cleanSubdomain = SFMC_SUBDOMAIN
    .replace('https://', '')
    .replace('.auth.marketingcloudapis.com', '')
    .replace('.rest.marketingcloudapis.com', '')
    .replace('.soap.marketingcloudapis.com', '');

  const authUrl = `https://${cleanSubdomain}.auth.marketingcloudapis.com/v2/token`;
  const bodyData = {
    grant_type: 'client_credentials',
    client_id: SFMC_CLIENT_ID,
    client_secret: SFMC_CLIENT_SECRET
  };
  if (SFMC_MID) bodyData.account_id = SFMC_MID;

  const response = await fetch(authUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(bodyData)
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`SFMC Auth Error (${response.status}): ${errText}`);
  }

  const data = await response.json();
  return {
    accessToken: data.access_token,
    soapEndpoint: `https://${cleanSubdomain}.soap.marketingcloudapis.com/Service.asmx`
  };
}

async function getExistingDEFields(accessToken, soapEndpoint) {
  const soapEnvelope = `<?xml version="1.0" encoding="UTF-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:a="http://schemas.xmlsoap.org/ws/2004/08/addressing">
  <s:Header>
    <a:Action s:mustUnderstand="1">Retrieve</a:Action>
    <a:To s:mustUnderstand="1">${soapEndpoint}</a:To>
    <fueloauth xmlns="http://exacttarget.com">${accessToken}</fueloauth>
  </s:Header>
  <s:Body>
    <RetrieveRequestMsg xmlns="http://exacttarget.com/wsdl/partnerAPI">
      <RetrieveRequest>
        <ObjectType>DataExtensionField</ObjectType>
        ${SFMC_MID ? `<Client><ClientID>${SFMC_MID}</ClientID></Client>` : ''}
        <Properties>Name</Properties>
        <Filter xsi:type="SimpleFilterPart" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
          <Property>DataExtension.CustomerKey</Property>
          <SimpleOperator>equals</SimpleOperator>
          <Value>${SFMC_DE_KEY}</Value>
        </Filter>
      </RetrieveRequest>
    </RetrieveRequestMsg>
  </s:Body>
</s:Envelope>`;

  const response = await fetch(soapEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'text/xml; charset=utf-8', 'SOAPAction': 'Retrieve' },
    body: soapEnvelope
  });

  const xmlText = await response.text();
  const nameMatches = [...xmlText.matchAll(/<Name>(.*?)<\/Name>/gi)].map(m => m[1]);
  const desired = [
    'EventID', 'SubscriberKey', 'JobID', 'EventType', 'EventDate',
    'CampaignName', 'EmailName', 'EmailAddress', 'Domain', 'IsUnique', 'BounceCategory'
  ];

  if (nameMatches.length > 0) {
    const existingLower = new Set(nameMatches.map(n => n.toLowerCase()));
    const validProps = desired.filter(p => existingLower.has(p.toLowerCase()));
    if (validProps.length > 0) return validProps;
  }

  return desired;
}

async function fetchAllEvents(accessToken, soapEndpoint) {
  const properties = await getExistingDEFields(accessToken, soapEndpoint);
  const propsXml = properties.map(p => `<Properties>${p}</Properties>`).join('\n');

  let allRecords = [];
  let continueRequestId = null;
  let pageCount = 0;

  do {
    pageCount++;
    const requestInner = continueRequestId
      ? `<ContinueRequest>${continueRequestId}</ContinueRequest>`
      : `<ObjectType>DataExtensionObject[${SFMC_DE_KEY}]</ObjectType>
         ${SFMC_MID ? `<Client><ClientID>${SFMC_MID}</ClientID></Client>` : ''}
         ${propsXml}`;

    const soapEnvelope = `<?xml version="1.0" encoding="UTF-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:a="http://schemas.xmlsoap.org/ws/2004/08/addressing">
  <s:Header>
    <a:Action s:mustUnderstand="1">Retrieve</a:Action>
    <a:To s:mustUnderstand="1">${soapEndpoint}</a:To>
    <fueloauth xmlns="http://exacttarget.com">${accessToken}</fueloauth>
  </s:Header>
  <s:Body>
    <RetrieveRequestMsg xmlns="http://exacttarget.com/wsdl/partnerAPI">
      <RetrieveRequest>${requestInner}</RetrieveRequest>
    </RetrieveRequestMsg>
  </s:Body>
</s:Envelope>`;

    const response = await fetch(soapEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset=utf-8', 'SOAPAction': 'Retrieve' },
      body: soapEnvelope
    });

    const xmlText = await response.text();

    if (!response.ok) {
      throw new Error(`SFMC SOAP HTTP Error (${response.status}): ${xmlText.slice(0, 300)}`);
    }

    const statusMatch = xmlText.match(/<OverallStatus>(.*?)<\/OverallStatus>/);
    const overallStatus = statusMatch ? statusMatch[1] : 'Unknown';

    if (overallStatus !== 'OK' && overallStatus !== 'MoreDataAvailable') {
      throw new Error(`SFMC SOAP Retrieve Error: OverallStatus="${overallStatus}" (DE_KEY="${SFMC_DE_KEY}", MID="${SFMC_MID || 'default'}")`);
    }

    const reqIdMatch = xmlText.match(/<RequestID>(.*?)<\/RequestID>/);
    continueRequestId = (overallStatus === 'MoreDataAvailable' && reqIdMatch) ? reqIdMatch[1] : null;

    const matches = xmlText.match(/<Results[\s\S]*?<\/Results>/g) || [];
    for (const resultXml of matches) {
      const record = {};
      for (const prop of properties) {
        const reg = new RegExp(`<Name>${prop}<\\/Name>\\s*<Value>(.*?)<\\/Value>`, 'i');
        const m = resultXml.match(reg);
        record[prop] = m ? m[1] : '';
      }
      if (!record.Domain && record.EmailAddress && record.EmailAddress.includes('@')) {
        record.Domain = record.EmailAddress.split('@')[1].toLowerCase();
      }
      allRecords.push(record);
    }

    console.log(`[SFMC SOAP Page ${pageCount}] Status=${overallStatus} | Filas acumuladas=${allRecords.length}`);
  } while (continueRequestId);

  return allRecords;
}

function parseDateES(dateStr) {
  if (!dateStr) return null;
  const esMatch = dateStr.match(/^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2}):(\d{2})/);
  if (esMatch) {
    return new Date(`${esMatch[3]}-${esMatch[2]}-${esMatch[1]}T${esMatch[4]}:${esMatch[5]}:${esMatch[6]}`);
  }
  const d = new Date(dateStr);
  return isNaN(d.getTime()) ? null : d;
}

app.use((req, res, next) => {
  if (req.method === 'GET' && (req.path === '/' || req.path === '/health')) {
    return res.status(200).json({ status: "ok", service: "sfmc-education-mcp", de_key: SFMC_DE_KEY });
  }
  const providedKey = req.headers['x-api-key'] || (req.headers['authorization'] ? req.headers['authorization'].replace('Bearer ', '') : null);
  if (providedKey && providedKey === VALID_API_KEY) return next();
  return res.status(401).json({ error: "Unauthorized" });
});

app.post('*', async (req, res) => {
  const { jsonrpc, id, method, params } = req.body || {};

  if (method === 'initialize') {
    return res.status(200).json({
      jsonrpc: jsonrpc || "2.0", id: id || 1,
      result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "sfmc-education-mcp", version: "1.0.0" } }
    });
  }

  if (method === 'tools/list') {
    return res.status(200).json({ jsonrpc: jsonrpc || "2.0", id: id || 1, result: { tools: TOOLS_DEFINITION } });
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    const args = params?.arguments || {};
    console.log(`[MCP Tool Call] Invocando ${toolName} con args:`, JSON.stringify(args));

    try {
      const { accessToken, soapEndpoint } = await getSFMCAccessToken();
      const events = await fetchAllEvents(accessToken, soapEndpoint);

      if (events.length === 0) {
        return res.status(200).json({
          jsonrpc: jsonrpc || "2.0", id: id || 1,
          result: {
            content: [{
              type: "text",
              text: JSON.stringify({
                status: "warning_empty_de",
                message: `SFMC respondió OK pero devolvió 0 registros para "${SFMC_DE_KEY}" (MID: ${SFMC_MID || 'default'}).`,
                records_found: 0
              })
            }]
          }
        });
      }

      let payload = {};

      if (toolName === 'query_edu_campaign_performance') {
        const byCamp = {};
        const byLeadType = {
          'Lead (00Q)': { Sent: 0, Opens: 0, Clicks: 0, Bounces: 0 },
          'Contact (003)': { Sent: 0, Opens: 0, Clicks: 0, Bounces: 0 }
        };
        for (const e of events) {
          if (args.campaign_filter && !e.CampaignName.includes(args.campaign_filter)) continue;
          const k = `${e.JobID}|${e.CampaignName}`;
          if (!byCamp[k]) {
            byCamp[k] = { JobID: e.JobID, CampaignName: e.CampaignName, EmailName: e.EmailName, Sent: 0, TotalOpens: 0, UniqueOpens: 0, Clicks: 0, Bounces: 0 };
          }
          const lt = e.SubscriberKey.startsWith('00Q') ? 'Lead (00Q)' : 'Contact (003)';
          if (e.EventType === 'Sent') { byCamp[k].Sent++; byLeadType[lt].Sent++; }
          if (e.EventType === 'Open') {
            byCamp[k].TotalOpens++; byLeadType[lt].Opens++;
            if (e.IsUnique === 'True' || e.IsUnique === 'true' || !e.IsUnique) byCamp[k].UniqueOpens++;
          }
          if (e.EventType === 'Click') { byCamp[k].Clicks++; byLeadType[lt].Clicks++; }
          if (e.EventType === 'Bounce') { byCamp[k].Bounces++; byLeadType[lt].Bounces++; }
        }
        const campaigns = Object.values(byCamp).map(c => ({
          ...c,
          UniqueOpenRate: c.Sent ? ((c.UniqueOpens / c.Sent) * 100).toFixed(1) + '%' : '0%',
          ClickRate: c.Sent ? ((c.Clicks / c.Sent) * 100).toFixed(1) + '%' : '0%',
          BounceRate: c.Sent ? ((c.Bounces / c.Sent) * 100).toFixed(1) + '%' : '0%'
        }));
        payload = { total_events: events.length, lead_vs_contact: byLeadType, campaigns };
      }

      else if (toolName === 'query_edu_digital_body') {
        const bySub = {};
        for (const e of events) {
          if (!bySub[e.SubscriberKey]) {
            bySub[e.SubscriberKey] = {
              SubscriberKey: e.SubscriberKey,
              LeadType: e.SubscriberKey.startsWith('00Q') ? 'Lead (Prospecto)' : 'Contact (Solicitante/Alumno)',
              EmailAddress: e.EmailAddress,
              Sent: 0, Opens: 0, Clicks: 0, Bounces: 0,
              ClickedCap: false, ClickedAdmMat: false, ClickedOnb: false,
              Campaigns: new Set(), Timeline: []
            };
          }
          const s = bySub[e.SubscriberKey];
          if (e.CampaignName) s.Campaigns.add(e.CampaignName);
          if (e.EventType === 'Sent') s.Sent++;
          if (e.EventType === 'Open') s.Opens++;
          if (e.EventType === 'Click') {
            s.Clicks++;
            if (e.CampaignName.startsWith('CAP_')) s.ClickedCap = true;
            if (e.CampaignName.startsWith('ADM_') || e.CampaignName.startsWith('MAT_')) s.ClickedAdmMat = true;
            if (e.CampaignName.startsWith('ONB_')) s.ClickedOnb = true;
          }
          if (e.EventType === 'Bounce') s.Bounces++;
          if (args.subscriber_key && e.SubscriberKey === args.subscriber_key) {
            s.Timeline.push({ EventDate: e.EventDate, EventType: e.EventType, CampaignName: e.CampaignName, JobID: e.JobID });
          }
        }

        const allSubs = Object.values(bySub);
        if (args.subscriber_key && bySub[args.subscriber_key]) {
          const target = bySub[args.subscriber_key];
          payload = { contact: { ...target, Campaigns: Array.from(target.Campaigns) } };
        } else {
          payload = {
            segment_totals: {
              total_unique_contacts: allSubs.length,
              indecisos_opens4_no_click: allSubs.filter(s => s.Opens >= 4 && s.Clicks === 0).length,
              dropoff_openday_to_matricula: allSubs.filter(s => s.ClickedCap && !s.ClickedAdmMat).length,
              super_engaged_onboarding_sep: allSubs.filter(s => s.ClickedOnb && s.Clicks >= 2).length
            },
            sample_indecisos: allSubs.filter(s => s.Opens >= 4 && s.Clicks === 0).slice(0, 10).map(s => ({ ...s, Campaigns: Array.from(s.Campaigns) })),
            sample_dropoff_matricula: allSubs.filter(s => s.ClickedCap && !s.ClickedAdmMat).slice(0, 10).map(s => ({ ...s, Campaigns: Array.from(s.Campaigns) })),
            top_onboarding_ambassadors: allSubs.filter(s => s.ClickedOnb).sort((a, b) => b.Clicks - a.Clicks).slice(0, 5).map(s => ({ ...s, Campaigns: Array.from(s.Campaigns) }))
          };
        }
      }

      else if (toolName === 'query_edu_temporal_patterns') {
        const hours = { Sent: {}, Open: {}, Click: {} };
        const days = { Sent: {}, Open: {}, Click: {} };
        const byMonth = {};
        const dayNames = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
        const firstSend = {}, firstOpen = {}, firstClick = {};

        for (const e of events) {
          const dt = parseDateES(e.EventDate);
          if (!dt || !hours[e.EventType]) continue;
          const h = dt.getHours();
          const dName = dayNames[dt.getDay()];
          const ym = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;

          hours[e.EventType][h] = (hours[e.EventType][h] || 0) + 1;
          days[e.EventType][dName] = (days[e.EventType][dName] || 0) + 1;
          if (!byMonth[ym]) byMonth[ym] = { Sent: 0, Open: 0, Click: 0, Bounce: 0 };
          byMonth[ym][e.EventType]++;

          const pair = `${e.SubscriberKey}|${e.JobID}`;
          if (e.EventType === 'Sent' && !firstSend[pair]) firstSend[pair] = dt;
          if (e.EventType === 'Open' && !firstOpen[pair]) firstOpen[pair] = dt;
          if (e.EventType === 'Click' && !firstClick[pair]) firstClick[pair] = dt;
        }

        let openDelays = [], clickDelays = [];
        for (const pair of Object.keys(firstOpen)) {
          if (firstSend[pair]) {
            const diff = (firstOpen[pair] - firstSend[pair]) / 60000;
            if (diff >= 0) openDelays.push(diff);
          }
        }
        for (const pair of Object.keys(firstClick)) {
          if (firstOpen[pair]) {
            const diff = (firstClick[pair] - firstOpen[pair]) / 60000;
            if (diff >= 0) clickDelays.push(diff);
          }
        }
        const avg = arr => arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : 0;

        payload = {
          by_hour: hours,
          by_day_of_week: days,
          monthly_evolution: byMonth,
          avg_open_delay_minutes: avg(openDelays),
          avg_click_delay_minutes: avg(clickDelays)
        };
      }

      else if (toolName === 'query_edu_fatigue_and_health') {
        const bySub = {};
        const emailsSeen = {};
        const firstSend = {}, firstOpen = {}, firstClick = {};
        let totalSent = 0, totalUniqueOpens = 0, totalClicks = 0, totalBounces = 0;

        for (const e of events) {
          if (!bySub[e.SubscriberKey]) bySub[e.SubscriberKey] = { SubscriberKey: e.SubscriberKey, EmailAddress: e.EmailAddress, Sent: 0, Opens: 0, Clicks: 0, Bounces: 0 };
          if (!emailsSeen[e.EmailAddress]) emailsSeen[e.EmailAddress] = new Set();
          emailsSeen[e.EmailAddress].add(e.SubscriberKey);

          const pair = `${e.SubscriberKey}|${e.JobID}`;
          if (e.EventType === 'Sent') { bySub[e.SubscriberKey].Sent++; totalSent++; firstSend[pair] = true; }
          if (e.EventType === 'Open') {
            bySub[e.SubscriberKey].Opens++; firstOpen[pair] = true;
            if (e.IsUnique === 'True' || e.IsUnique === 'true' || !e.IsUnique) totalUniqueOpens++;
          }
          if (e.EventType === 'Click') { bySub[e.SubscriberKey].Clicks++; totalClicks++; firstClick[pair] = true; }
          if (e.EventType === 'Bounce') { bySub[e.SubscriberKey].Bounces++; totalBounces++; }
        }

        let opensWithoutSend = 0, clicksWithoutOpen = 0;
        for (const pair of Object.keys(firstOpen)) if (!firstSend[pair]) opensWithoutSend++;
        for (const pair of Object.keys(firstClick)) if (!firstOpen[pair]) clicksWithoutOpen++;

        const subs = Object.values(bySub);
        const duplicateEmails = Object.entries(emailsSeen).filter(([_, set]) => set.size > 1).length;
        const topBombarded = [...subs].sort((a, b) => b.Sent - a.Sent).slice(0, args.top_n || 20);
        const saturatedZeroOpen = subs.filter(s => s.Sent >= 8 && s.Opens === 0);
        const hardBounced = subs.filter(s => s.Bounces >= 1);

        payload = {
          global_kpis: {
            unique_contacts: subs.length,
            avg_emails_per_contact: (totalSent / subs.length).toFixed(2),
            unique_open_rate: ((totalUniqueOpens / totalSent) * 100).toFixed(1) + '%',
            click_rate: ((totalClicks / totalSent) * 100).toFixed(1) + '%',
            bounce_rate: ((totalBounces / totalSent) * 100).toFixed(1) + '%',
            program_health_score_0_100: Math.max(0, Math.min(100, Math.round(70 + ((totalUniqueOpens / totalSent) * 30) - ((totalBounces / totalSent) * 150))))
          },
          quality_and_anomalies: {
            duplicate_email_addresses: duplicateEmails,
            opens_without_prior_send: opensWithoutSend,
            clicks_without_prior_open: clicksWithoutOpen,
            saturated_contacts_to_suppress: saturatedZeroOpen.length,
            bounced_contacts_to_clean: hardBounced.length
          },
          top_20_bombarded: topBombarded
        };
      }

      else if (toolName === 'query_edu_domain_analysis') {
        const byDom = {};
        for (const e of events) {
          const dom = e.Domain || (e.EmailAddress && e.EmailAddress.includes('@') ? e.EmailAddress.split('@')[1].toLowerCase() : 'desconocido');
          if (!byDom[dom]) byDom[dom] = { Domain: dom, Sent: 0, Opens: 0, Clicks: 0, Bounces: 0 };
          if (e.EventType === 'Sent') byDom[dom].Sent++;
          if (e.EventType === 'Open') byDom[dom].Opens++;
          if (e.EventType === 'Click') byDom[dom].Clicks++;
          if (e.EventType === 'Bounce') byDom[dom].Bounces++;
        }
        const domains = Object.values(byDom).map(d => ({
          ...d,
          OpenRate: d.Sent ? ((d.Opens / d.Sent) * 100).toFixed(1) + '%' : '0%',
          ClickRate: d.Sent ? ((d.Clicks / d.Sent) * 100).toFixed(1) + '%' : '0%',
          BounceRate: d.Sent ? ((d.Bounces / d.Sent) * 100).toFixed(1) + '%' : '0%'
        }));
        payload = { domains };
      }

      return res.status(200).json({
        jsonrpc: jsonrpc || "2.0", id: id || 1,
        result: { content: [{ type: "text", text: JSON.stringify(payload) }] }
      });
    } catch (err) {
      console.error(`[MCP Tool Error] ${toolName}:`, err.message);
      return res.status(200).json({
        jsonrpc: jsonrpc || "2.0", id: id || 1,
        result: { content: [{ type: "text", text: JSON.stringify({ status: "error", message: err.message }) }], isError: true }
      });
    }
  }

  return res.status(200).json({ jsonrpc: "2.0", id: id || 1, result: { status: "ready" } });
});

app.get(['/sse', '/mcp/sse', '/messages', '/mcp/messages'], (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.status(200).send(`event: endpoint\ndata: /messages\n\n`);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => console.log(`New SFMC Education MCP Web Service listening on ${PORT} | DE_KEY=${SFMC_DE_KEY}`));
