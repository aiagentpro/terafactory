// ruleid: js-tls-reject-unauthorized
https.request({ host: "api", rejectUnauthorized: false });
// ok: js-tls-reject-unauthorized
https.request({ host: "api", rejectUnauthorized: true });
