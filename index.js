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
    description: "Analiza rendimiento de campañas universitarias por JobID, CampaignName, JourneyName y Channel (Email y WhatsApp): Sent, Opens/Read, Clicks, Replied, Bounces/Failed, tasas y comparativa Leads (00Q) vs Contacts (003).",
    inputSchema: {
      type: "object",
      properties: {
        campaign_filter: { type: "string", description: "Prefijo o nombre opcional de campaña (CAP_, ADM_, MAT_, ONB_)" },
        journey_filter: { type: "string", description: "Nombre o parte del JourneyName opcional (ej. Campus Visit, Scholarships, Rescue)" },
        channel_filter: { type: "string", description: "Canal opcional: Email o WhatsApp" }
      }
    }
  },
  {
    name: "query_edu_whatsapp_and_journeys",
    description: "Analiza en profundidad el canal WhatsApp (Sent, Delivered, Read, Click, Replied, Failed, motivos de fallo como User Opted Out, rendimiento por plantilla WhatsAppTemplateName) y cruza Email vs WhatsApp por cada JourneyName.",
    inputSchema: {
      type: "object",
      properties: {
        journey_filter: { type: "string", description: "Nombre o parte del JourneyName opcional para filtrar el análisis" }
      }
    }
  },
  {
    name: "query_edu_digital_body",
    description: "Analiza el digital body omnicanal (Email + WhatsApp) a nivel de contacto (ID18): devuelve la cronología de un SubscriberKey concreto o extrae segmentos accionables (indecisos >=4 opens sin clic, rescatables por WhatsApp que ignoran Email, respuestas WhatsApp de alta intención, opt-out WhatsApp, fuga entre Captación y Matrícula).",
    inputSchema: {
      type: "object",
      properties: {
        subscriber_key: { type: "string", description: "ID18 de Salesforce opcional (ej. 00Q... o 003...)" },
        journey_filter: { type: "string", description: "Nombre o parte del JourneyName opcional" }
      }
    }
  },
  {
    name: "query_edu_temporal_patterns",
    description: "Analiza patrones temporales (Email y WhatsApp): día y hora con más envíos, aperturas/lecturas, clics y respuestas, tiempos medios de demora (envío->apertura Email, apertura->clic Email, envío->lectura WhatsApp, lectura->respuesta WhatsApp) y evolución mensual.",
    inputSchema: {
      type: "object",
      properties: {
        channel_filter: { type: "string", description: "Canal opcional: Email o WhatsApp" },
        journey_filter: { type: "string", description: "Nombre o parte del JourneyName opcional" }
      }
    }
  },
  {
    name: "query_edu_fatigue_and_health",
    description: "Evalúa frecuencia media de envíos (Email + WhatsApp), top contactos más bombardeados, Health Score (0-100), contactos a limpiar (bounces y opt-outs de WhatsApp), motivos de fallo WhatsApp y anomalías de integridad.",
    inputSchema: {
      type: "object",
      properties: {
        top_n: { type: "number", description: "Número de contactos en ranking (por defecto 20)" },
        channel_filter: { type: "string", description: "Canal opcional: Email o WhatsApp" }
      }
    }
  },
  {
    name: "query_edu_domain_analysis",
    description: "Compara entregabilidad, aperturas, clics y tasa de bounce por dominio de correo (@gmail.com, @hotmail.com, @outlook.com, etc.) sobre el canal Email.",
    inputSchema: {
      type: "object",
      properties: {
        journey_filter: { type: "string", description: "Nombre o parte del JourneyName opcional" }
      }
    }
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
    'EventID', 'SubscriberKey', 'JobID', 'Channel', 'EventType', 'EventDate',
    'JourneyName', 'CampaignName', 'EmailName', 'WhatsAppTemplateName',
    'EmailAddress', 'Domain', 'PhoneNumber', 'ProgramOfInterest',
    'IsUnique', 'LinkURL', 'BounceCategory', 'WhatsAppFailureReason'
  ];

  if (nameMatches.length > 0) {
    const existingLower = new Set(nameMatches.map(n => n.toLowerCase()));
    const validProps = desired.filter(p => existingLower.has(p.toLowerCase()));
    if (validProps.length > 0) return validProps;
  }

  return [
    'EventID', 'SubscriberKey', 'JobID', 'EventType', 'EventDate',
    'CampaignName', 'EmailName', 'EmailAddress', 'Domain', 'IsUnique', 'BounceCategory'
  ];
}

function normalizeRecord(record) {
  if (!record.Domain && record.EmailAddress && record.EmailAddress.includes('@')) {
    record.Domain = record.EmailAddress.split('@')[1].toLowerCase();
  }
  if (!record.Channel) {
    const waTypes = new Set(['Delivered', 'Read', 'Replied', 'Failed']);
    if (record.WhatsAppTemplateName || waTypes.has(record.EventType)) {
      record.Channel = 'WhatsApp';
    } else {
      record.Channel = 'Email';
    }
  }
  if (!record.JourneyName) {
    record.JourneyName = record.CampaignName || 'Sin Journey';
  }
  return record;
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
      allRecords.push(normalizeRecord(record));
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

function pct(num, den) {
  return den ? ((num / den) * 100).toFixed(1) + '%' : '0.0%';
}

function filterEvents(events, args) {
  return events.filter(e => {
    if (args.campaign_filter && !(e.CampaignName || '').toLowerCase().includes(args.campaign_filter.toLowerCase())) return false;
    if (args.journey_filter && !(e.JourneyName || '').toLowerCase().includes(args.journey_filter.toLowerCase())) return false;
    if (args.channel_filter && (e.Channel || '').toLowerCase() !== args.channel_filter.toLowerCase()) return false;
    return true;
  });
}

app.use((req, res, next) => {
  if (req.method === 'GET' && (req.path === '/' || req.path === '/health')) {
    return res.status(200).json({ status: "ok", service: "sfmc-education-mcp", version: "2.0.0", de_key: SFMC_DE_KEY });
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
      result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "sfmc-education-mcp", version: "2.0.0" } }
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
      const allEvents = await fetchAllEvents(accessToken, soapEndpoint);

      if (allEvents.length === 0) {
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

      const events = filterEvents(allEvents, args);
      let payload = {};

      if (toolName === 'query_edu_campaign_performance') {
        const byCamp = {};
        const byJourney = {};
        const byChannel = {
          Email: { Sent: 0, UniqueOpens: 0, TotalOpens: 0, Clicks: 0, Bounces: 0 },
          WhatsApp: { Sent: 0, Delivered: 0, Read: 0, Clicks: 0, Replied: 0, Failed: 0 }
        };
        const byLeadType = {
          'Lead (00Q)': { EmailSent: 0, EmailOpens: 0, EmailClicks: 0, EmailBounces: 0, WASent: 0, WARead: 0, WAClicks: 0, WAReplied: 0, WAFailed: 0 },
          'Contact (003)': { EmailSent: 0, EmailOpens: 0, EmailClicks: 0, EmailBounces: 0, WASent: 0, WARead: 0, WAClicks: 0, WAReplied: 0, WAFailed: 0 }
        };

        for (const e of events) {
          const ch = e.Channel === 'WhatsApp' ? 'WhatsApp' : 'Email';
          const jName = e.JourneyName || 'Sin Journey';
          const k = `${e.JobID}|${e.CampaignName}|${ch}`;

          if (!byCamp[k]) {
            byCamp[k] = {
              JobID: e.JobID,
              JourneyName: jName,
              CampaignName: e.CampaignName,
              Channel: ch,
              AssetName: ch === 'WhatsApp' ? (e.WhatsAppTemplateName || e.EmailName) : e.EmailName,
              Sent: 0, Delivered: 0, TotalOpensOrRead: 0, UniqueOpensOrRead: 0,
              Clicks: 0, Replied: 0, BouncesOrFailed: 0
            };
          }
          if (!byJourney[jName]) {
            byJourney[jName] = {
              JourneyName: jName,
              CampaignName: e.CampaignName,
              EmailSent: 0, EmailUniqueOpens: 0, EmailClicks: 0, EmailBounces: 0,
              WASent: 0, WADelivered: 0, WARead: 0, WAClicks: 0, WAReplied: 0, WAFailed: 0
            };
          }

          const lt = (e.SubscriberKey || '').startsWith('00Q') ? 'Lead (00Q)' : 'Contact (003)';

          if (ch === 'Email') {
            if (e.EventType === 'Sent') { byCamp[k].Sent++; byJourney[jName].EmailSent++; byChannel.Email.Sent++; byLeadType[lt].EmailSent++; }
            if (e.EventType === 'Open') {
              byCamp[k].TotalOpensOrRead++; byChannel.Email.TotalOpens++; byLeadType[lt].EmailOpens++;
              if (e.IsUnique === 'True' || e.IsUnique === 'true' || !e.IsUnique) {
                byCamp[k].UniqueOpensOrRead++; byJourney[jName].EmailUniqueOpens++; byChannel.Email.UniqueOpens++;
              }
            }
            if (e.EventType === 'Click') { byCamp[k].Clicks++; byJourney[jName].EmailClicks++; byChannel.Email.Clicks++; byLeadType[lt].EmailClicks++; }
            if (e.EventType === 'Bounce') { byCamp[k].BouncesOrFailed++; byJourney[jName].EmailBounces++; byChannel.Email.Bounces++; byLeadType[lt].EmailBounces++; }
          } else {
            if (e.EventType === 'Sent') { byCamp[k].Sent++; byJourney[jName].WASent++; byChannel.WhatsApp.Sent++; byLeadType[lt].WASent++; }
            if (e.EventType === 'Delivered') { byCamp[k].Delivered++; byJourney[jName].WADelivered++; byChannel.WhatsApp.Delivered++; }
            if (e.EventType === 'Read') { byCamp[k].TotalOpensOrRead++; byCamp[k].UniqueOpensOrRead++; byJourney[jName].WARead++; byChannel.WhatsApp.Read++; byLeadType[lt].WARead++; }
            if (e.EventType === 'Click') { byCamp[k].Clicks++; byJourney[jName].WAClicks++; byChannel.WhatsApp.Clicks++; byLeadType[lt].WAClicks++; }
            if (e.EventType === 'Replied') { byCamp[k].Replied++; byJourney[jName].WAReplied++; byChannel.WhatsApp.Replied++; byLeadType[lt].WAReplied++; }
            if (e.EventType === 'Failed') { byCamp[k].BouncesOrFailed++; byJourney[jName].WAFailed++; byChannel.WhatsApp.Failed++; byLeadType[lt].WAFailed++; }
          }
        }

        const campaigns = Object.values(byCamp).map(c => ({
          ...c,
          OpenOrReadRate: c.Channel === 'WhatsApp' ? pct(c.UniqueOpensOrRead, c.Delivered || c.Sent) : pct(c.UniqueOpensOrRead, c.Sent),
          ClickRate: c.Channel === 'WhatsApp' ? pct(c.Clicks, c.Delivered || c.Sent) : pct(c.Clicks, c.Sent),
          ReplyRate: c.Channel === 'WhatsApp' ? pct(c.Replied, c.Delivered || c.Sent) : 'N/A',
          BounceOrFailRate: pct(c.BouncesOrFailed, c.Sent + (c.Channel === 'WhatsApp' ? c.BouncesOrFailed : 0))
        }));

        const journeys = Object.values(byJourney).map(j => ({
          ...j,
          EmailOpenRate: pct(j.EmailUniqueOpens, j.EmailSent),
          EmailClickRate: pct(j.EmailClicks, j.EmailSent),
          EmailBounceRate: pct(j.EmailBounces, j.EmailSent),
          WADeliveryRate: pct(j.WADelivered, j.WASent),
          WAReadRate: pct(j.WARead, j.WADelivered || j.WASent),
          WAClickRate: pct(j.WAClicks, j.WADelivered || j.WASent),
          WAReplyRate: pct(j.WAReplied, j.WADelivered || j.WASent)
        }));

        payload = {
          total_events: events.length,
          channel_summary: {
            Email: {
              ...byChannel.Email,
              UniqueOpenRate: pct(byChannel.Email.UniqueOpens, byChannel.Email.Sent),
              ClickRate: pct(byChannel.Email.Clicks, byChannel.Email.Sent),
              BounceRate: pct(byChannel.Email.Bounces, byChannel.Email.Sent)
            },
            WhatsApp: {
              ...byChannel.WhatsApp,
              DeliveryRate: pct(byChannel.WhatsApp.Delivered, byChannel.WhatsApp.Sent),
              ReadRate: pct(byChannel.WhatsApp.Read, byChannel.WhatsApp.Delivered || byChannel.WhatsApp.Sent),
              ClickRate: pct(byChannel.WhatsApp.Clicks, byChannel.WhatsApp.Delivered || byChannel.WhatsApp.Sent),
              ReplyRate: pct(byChannel.WhatsApp.Replied, byChannel.WhatsApp.Delivered || byChannel.WhatsApp.Sent)
            }
          },
          by_journey: journeys,
          lead_vs_contact: byLeadType,
          campaigns
        };
      }

      else if (toolName === 'query_edu_whatsapp_and_journeys') {
        const waTotals = { Sent: 0, Delivered: 0, Read: 0, Click: 0, Replied: 0, Failed: 0 };
        const failReasons = {};
        const byTemplate = {};
        const byJourney = {};

        for (const e of events) {
          const ch = e.Channel === 'WhatsApp' ? 'WhatsApp' : 'Email';
          const jName = e.JourneyName || 'Sin Journey';

          if (!byJourney[jName]) {
            byJourney[jName] = {
              JourneyName: jName,
              Email: { Sent: 0, UniqueOpens: 0, Clicks: 0, Bounces: 0 },
              WhatsApp: { Sent: 0, Delivered: 0, Read: 0, Clicks: 0, Replied: 0, Failed: 0 }
            };
          }

          if (ch === 'Email') {
            if (e.EventType === 'Sent') byJourney[jName].Email.Sent++;
            if (e.EventType === 'Open' && (e.IsUnique === 'True' || e.IsUnique === 'true' || !e.IsUnique)) byJourney[jName].Email.UniqueOpens++;
            if (e.EventType === 'Click') byJourney[jName].Email.Clicks++;
            if (e.EventType === 'Bounce') byJourney[jName].Email.Bounces++;
          } else {
            if (waTotals[e.EventType] !== undefined) waTotals[e.EventType]++;
            if (e.EventType === 'Sent') byJourney[jName].WhatsApp.Sent++;
            if (e.EventType === 'Delivered') byJourney[jName].WhatsApp.Delivered++;
            if (e.EventType === 'Read') byJourney[jName].WhatsApp.Read++;
            if (e.EventType === 'Click') byJourney[jName].WhatsApp.Clicks++;
            if (e.EventType === 'Replied') byJourney[jName].WhatsApp.Replied++;
            if (e.EventType === 'Failed') {
              byJourney[jName].WhatsApp.Failed++;
              const reason = e.WhatsAppFailureReason || 'Unknown Failure';
              failReasons[reason] = (failReasons[reason] || 0) + 1;
            }

            const tpl = e.WhatsAppTemplateName || 'Plantilla sin nombre';
            const tk = `${jName}|${tpl}`;
            if (!byTemplate[tk]) {
              byTemplate[tk] = { JourneyName: jName, WhatsAppTemplateName: tpl, JobID: e.JobID, Sent: 0, Delivered: 0, Read: 0, Click: 0, Replied: 0, Failed: 0 };
            }
            if (byTemplate[tk][e.EventType] !== undefined) byTemplate[tk][e.EventType]++;
          }
        }

        const templates = Object.values(byTemplate).map(t => ({
          ...t,
          DeliveryRate: pct(t.Delivered, t.Sent),
          ReadRate: pct(t.Read, t.Delivered || t.Sent),
          ClickRate: pct(t.Click, t.Delivered || t.Sent),
          ReplyRate: pct(t.Replied, t.Delivered || t.Sent)
        }));

        const crossChannelByJourney = Object.values(byJourney).map(j => ({
          JourneyName: j.JourneyName,
          EmailSent: j.Email.Sent,
          EmailOpenRate: pct(j.Email.UniqueOpens, j.Email.Sent),
          EmailClickRate: pct(j.Email.Clicks, j.Email.Sent),
          EmailBounceRate: pct(j.Email.Bounces, j.Email.Sent),
          WASent: j.WhatsApp.Sent,
          WADelivered: j.WhatsApp.Delivered,
          WADeliveryRate: pct(j.WhatsApp.Delivered, j.WhatsApp.Sent),
          WAReadRate: pct(j.WhatsApp.Read, j.WhatsApp.Delivered || j.WhatsApp.Sent),
          WAClickRate: pct(j.WhatsApp.Clicks, j.WhatsApp.Delivered || j.WhatsApp.Sent),
          WAReplyRate: pct(j.WhatsApp.Replied, j.WhatsApp.Delivered || j.WhatsApp.Sent),
          WAFailed: j.WhatsApp.Failed
        }));

        payload = {
          whatsapp_global_kpis: {
            ...waTotals,
            DeliveryRate: pct(waTotals.Delivered, waTotals.Sent),
            ReadRate: pct(waTotals.Read, waTotals.Delivered || waTotals.Sent),
            ClickRate: pct(waTotals.Click, waTotals.Delivered || waTotals.Sent),
            ReplyRate: pct(waTotals.Replied, waTotals.Delivered || waTotals.Sent)
          },
          whatsapp_failure_reasons: failReasons,
          by_whatsapp_template: templates,
          cross_channel_by_journey: crossChannelByJourney
        };
      }

      else if (toolName === 'query_edu_digital_body') {
        const bySub = {};
        for (const e of events) {
          if (!bySub[e.SubscriberKey]) {
            bySub[e.SubscriberKey] = {
              SubscriberKey: e.SubscriberKey,
              LeadType: (e.SubscriberKey || '').startsWith('00Q') ? 'Lead (Prospecto)' : 'Contact (Solicitante/Alumno)',
              EmailAddress: e.EmailAddress,
              PhoneNumber: e.PhoneNumber || '',
              ProgramOfInterest: e.ProgramOfInterest || '',
              Sent: 0, Opens: 0, Clicks: 0, Bounces: 0,
              EmailSent: 0, EmailOpens: 0, EmailClicks: 0, EmailBounces: 0,
              WASent: 0, WADelivered: 0, WARead: 0, WAClicks: 0, WAReplied: 0, WAFailed: 0,
              WAOptOut: false,
              ClickedCap: false, ClickedAdmMat: false, ClickedOnb: false,
              Journeys: new Set(), Campaigns: new Set(), Timeline: []
            };
          }
          const s = bySub[e.SubscriberKey];
          if (e.JourneyName) s.Journeys.add(e.JourneyName);
          if (e.CampaignName) s.Campaigns.add(e.CampaignName);
          if (e.ProgramOfInterest && !s.ProgramOfInterest) s.ProgramOfInterest = e.ProgramOfInterest;
          if (e.PhoneNumber && !s.PhoneNumber) s.PhoneNumber = e.PhoneNumber;

          const ch = e.Channel === 'WhatsApp' ? 'WhatsApp' : 'Email';
          if (ch === 'Email') {
            if (e.EventType === 'Sent') { s.Sent++; s.EmailSent++; }
            if (e.EventType === 'Open') { s.Opens++; s.EmailOpens++; }
            if (e.EventType === 'Click') {
              s.Clicks++; s.EmailClicks++;
              if ((e.CampaignName || '').startsWith('CAP_')) s.ClickedCap = true;
              if ((e.CampaignName || '').startsWith('ADM_') || (e.CampaignName || '').startsWith('MAT_')) s.ClickedAdmMat = true;
              if ((e.CampaignName || '').startsWith('ONB_')) s.ClickedOnb = true;
            }
            if (e.EventType === 'Bounce') { s.Bounces++; s.EmailBounces++; }
          } else {
            if (e.EventType === 'Sent') { s.Sent++; s.WASent++; }
            if (e.EventType === 'Delivered') s.WADelivered++;
            if (e.EventType === 'Read') { s.Opens++; s.WARead++; }
            if (e.EventType === 'Click') {
              s.Clicks++; s.WAClicks++;
              if ((e.CampaignName || '').startsWith('CAP_')) s.ClickedCap = true;
              if ((e.CampaignName || '').startsWith('ADM_') || (e.CampaignName || '').startsWith('MAT_')) s.ClickedAdmMat = true;
              if ((e.CampaignName || '').startsWith('ONB_')) s.ClickedOnb = true;
            }
            if (e.EventType === 'Replied') s.WAReplied++;
            if (e.EventType === 'Failed') {
              s.WAFailed++;
              if ((e.WhatsAppFailureReason || '').toLowerCase().includes('opt')) s.WAOptOut = true;
            }
          }

          if (args.subscriber_key && e.SubscriberKey === args.subscriber_key) {
            s.Timeline.push({
              EventDate: e.EventDate,
              Channel: ch,
              EventType: e.EventType,
              JourneyName: e.JourneyName,
              CampaignName: e.CampaignName,
              Asset: ch === 'WhatsApp' ? e.WhatsAppTemplateName : e.EmailName,
              FailureOrBounce: ch === 'WhatsApp' ? e.WhatsAppFailureReason : e.BounceCategory,
              JobID: e.JobID
            });
          }
        }

        const serialize = s => ({ ...s, Journeys: Array.from(s.Journeys), Campaigns: Array.from(s.Campaigns) });
        const allSubs = Object.values(bySub);

        if (args.subscriber_key && bySub[args.subscriber_key]) {
          payload = { contact: serialize(bySub[args.subscriber_key]) };
        } else {
          const indecisos = allSubs.filter(s => s.EmailOpens >= 4 && s.EmailClicks === 0);
          const dropoff = allSubs.filter(s => s.ClickedCap && !s.ClickedAdmMat);
          const emailIgnoredWaEngaged = allSubs.filter(s => s.EmailSent >= 2 && s.EmailOpens === 0 && (s.WARead >= 1 || s.WAReplied >= 1));
          const waRepliedHighIntent = allSubs.filter(s => s.WAReplied >= 1);
          const waOptOut = allSubs.filter(s => s.WAOptOut);

          payload = {
            segment_totals: {
              total_unique_contacts: allSubs.length,
              indecisos_opens4_no_click: indecisos.length,
              dropoff_captacion_to_admision_matricula: dropoff.length,
              email_ignored_but_whatsapp_engaged: emailIgnoredWaEngaged.length,
              whatsapp_replied_high_intent: waRepliedHighIntent.length,
              whatsapp_opted_out_contacts: waOptOut.length
            },
            sample_indecisos: indecisos.slice(0, 10).map(serialize),
            sample_email_ignored_wa_engaged: emailIgnoredWaEngaged.slice(0, 10).map(serialize),
            sample_wa_replied_high_intent: waRepliedHighIntent.sort((a, b) => b.WAReplied - a.WAReplied).slice(0, 10).map(serialize),
            sample_dropoff_matricula: dropoff.slice(0, 10).map(serialize)
          };
        }
      }

      else if (toolName === 'query_edu_temporal_patterns') {
        const hours = { Sent: {}, Open: {}, Read: {}, Click: {}, Replied: {} };
        const days = { Sent: {}, Open: {}, Read: {}, Click: {}, Replied: {} };
        const byMonth = {};
        const dayNames = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
        const firstEmailSend = {}, firstEmailOpen = {}, firstEmailClick = {};
        const firstWASend = {}, firstWARead = {}, firstWAReply = {};

        for (const e of events) {
          const dt = parseDateES(e.EventDate);
          if (!dt) continue;
          const h = dt.getHours();
          const dName = dayNames[dt.getDay()];
          const ym = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;

          if (hours[e.EventType]) {
            hours[e.EventType][h] = (hours[e.EventType][h] || 0) + 1;
            days[e.EventType][dName] = (days[e.EventType][dName] || 0) + 1;
          }
          if (!byMonth[ym]) byMonth[ym] = { Sent: 0, Open: 0, Read: 0, Click: 0, Replied: 0, Bounce: 0, Failed: 0 };
          if (byMonth[ym][e.EventType] !== undefined) byMonth[ym][e.EventType]++;

          const pair = `${e.SubscriberKey}|${e.JobID}`;
          if (e.Channel === 'WhatsApp') {
            if ((e.EventType === 'Sent' || e.EventType === 'Delivered') && !firstWASend[pair]) firstWASend[pair] = dt;
            if (e.EventType === 'Read' && !firstWARead[pair]) firstWARead[pair] = dt;
            if (e.EventType === 'Replied' && !firstWAReply[pair]) firstWAReply[pair] = dt;
          } else {
            if (e.EventType === 'Sent' && !firstEmailSend[pair]) firstEmailSend[pair] = dt;
            if (e.EventType === 'Open' && !firstEmailOpen[pair]) firstEmailOpen[pair] = dt;
            if (e.EventType === 'Click' && !firstEmailClick[pair]) firstEmailClick[pair] = dt;
          }
        }

        const calcDelays = (startMap, endMap) => {
          const arr = [];
          for (const pair of Object.keys(endMap)) {
            if (startMap[pair]) {
              const diff = (endMap[pair] - startMap[pair]) / 60000;
              if (diff >= 0) arr.push(diff);
            }
          }
          return arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : 0;
        };

        payload = {
          by_hour: hours,
          by_day_of_week: days,
          monthly_evolution: byMonth,
          avg_email_open_delay_minutes: calcDelays(firstEmailSend, firstEmailOpen),
          avg_email_click_delay_minutes: calcDelays(firstEmailOpen, firstEmailClick),
          avg_whatsapp_read_delay_minutes: calcDelays(firstWASend, firstWARead),
          avg_whatsapp_reply_delay_minutes: calcDelays(firstWARead, firstWAReply)
        };
      }

      else if (toolName === 'query_edu_fatigue_and_health') {
        const bySub = {};
        const emailsSeen = {};
        const firstSend = {}, firstOpen = {}, firstClick = {};
        const waFailReasons = {};
        let emailSent = 0, emailUniqueOpens = 0, emailClicks = 0, emailBounces = 0;
        let waSent = 0, waDelivered = 0, waRead = 0, waClicks = 0, waReplied = 0, waFailed = 0;

        for (const e of events) {
          if (!bySub[e.SubscriberKey]) {
            bySub[e.SubscriberKey] = {
              SubscriberKey: e.SubscriberKey, EmailAddress: e.EmailAddress,
              TotalSent: 0, EmailSent: 0, EmailOpens: 0, EmailClicks: 0, Bounces: 0,
              WASent: 0, WARead: 0, WAReplied: 0, WAFailed: 0
            };
          }
          if (e.EmailAddress) {
            if (!emailsSeen[e.EmailAddress]) emailsSeen[e.EmailAddress] = new Set();
            emailsSeen[e.EmailAddress].add(e.SubscriberKey);
          }

          const s = bySub[e.SubscriberKey];
          const pair = `${e.SubscriberKey}|${e.JobID}`;
          if (e.Channel === 'WhatsApp') {
            if (e.EventType === 'Sent') { s.TotalSent++; s.WASent++; waSent++; }
            if (e.EventType === 'Delivered') waDelivered++;
            if (e.EventType === 'Read') { s.WARead++; waRead++; }
            if (e.EventType === 'Click') waClicks++;
            if (e.EventType === 'Replied') { s.WAReplied++; waReplied++; }
            if (e.EventType === 'Failed') {
              s.WAFailed++; waFailed++;
              const reason = e.WhatsAppFailureReason || 'Unknown';
              waFailReasons[reason] = (waFailReasons[reason] || 0) + 1;
            }
          } else {
            if (e.EventType === 'Sent') { s.TotalSent++; s.EmailSent++; emailSent++; firstSend[pair] = true; }
            if (e.EventType === 'Open') {
              s.EmailOpens++; firstOpen[pair] = true;
              if (e.IsUnique === 'True' || e.IsUnique === 'true' || !e.IsUnique) emailUniqueOpens++;
            }
            if (e.EventType === 'Click') { s.EmailClicks++; emailClicks++; firstClick[pair] = true; }
            if (e.EventType === 'Bounce') { s.Bounces++; emailBounces++; }
          }
        }

        let opensWithoutSend = 0, clicksWithoutOpen = 0;
        for (const pair of Object.keys(firstOpen)) if (!firstSend[pair]) opensWithoutSend++;
        for (const pair of Object.keys(firstClick)) if (!firstOpen[pair]) clicksWithoutOpen++;

        const subs = Object.values(bySub);
        const duplicateEmails = Object.entries(emailsSeen).filter(([_, set]) => set.size > 1).length;
        const topBombarded = [...subs].sort((a, b) => b.TotalSent - a.TotalSent).slice(0, args.top_n || 20);
        const saturatedZeroEngage = subs.filter(s => s.TotalSent >= 6 && s.EmailOpens === 0 && s.WARead === 0);
        const hardBounced = subs.filter(s => s.Bounces >= 1);
        const waFailedSubs = subs.filter(s => s.WAFailed >= 1);

        const openRatio = emailSent ? emailUniqueOpens / emailSent : 0;
        const bounceRatio = emailSent ? emailBounces / emailSent : 0;

        payload = {
          global_kpis: {
            unique_contacts: subs.length,
            avg_impacts_per_contact: subs.length ? ((emailSent + waSent) / subs.length).toFixed(2) : '0',
            email_unique_open_rate: pct(emailUniqueOpens, emailSent),
            email_click_rate: pct(emailClicks, emailSent),
            email_bounce_rate: pct(emailBounces, emailSent),
            whatsapp_delivery_rate: pct(waDelivered, waSent),
            whatsapp_read_rate: pct(waRead, waDelivered || waSent),
            whatsapp_reply_rate: pct(waReplied, waDelivered || waSent),
            program_health_score_0_100: Math.max(0, Math.min(100, Math.round(70 + (openRatio * 30) - (bounceRatio * 150))))
          },
          whatsapp_failure_reasons: waFailReasons,
          quality_and_anomalies: {
            duplicate_email_addresses: duplicateEmails,
            opens_without_prior_send: opensWithoutSend,
            clicks_without_prior_open: clicksWithoutOpen,
            saturated_contacts_to_suppress: saturatedZeroEngage.length,
            bounced_email_contacts_to_clean: hardBounced.length,
            whatsapp_failed_or_optout_contacts: waFailedSubs.length
          },
          top_bombarded: topBombarded
        };
      }

      else if (toolName === 'query_edu_domain_analysis') {
        const byDom = {};
        for (const e of events) {
          if (e.Channel === 'WhatsApp') continue;
          const dom = e.Domain || (e.EmailAddress && e.EmailAddress.includes('@') ? e.EmailAddress.split('@')[1].toLowerCase() : 'desconocido');
          if (!byDom[dom]) byDom[dom] = { Domain: dom, Sent: 0, Opens: 0, Clicks: 0, Bounces: 0 };
          if (e.EventType === 'Sent') byDom[dom].Sent++;
          if (e.EventType === 'Open') byDom[dom].Opens++;
          if (e.EventType === 'Click') byDom[dom].Clicks++;
          if (e.EventType === 'Bounce') byDom[dom].Bounces++;
        }
        const domains = Object.values(byDom).map(d => ({
          ...d,
          OpenRate: pct(d.Opens, d.Sent),
          ClickRate: pct(d.Clicks, d.Sent),
          BounceRate: pct(d.Bounces, d.Sent)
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
app.listen(PORT, '0.0.0.0', () => console.log(`SFMC Education Omnichannel MCP Web Service v2.0 listening on ${PORT} | DE_KEY=${SFMC_DE_KEY}`));
