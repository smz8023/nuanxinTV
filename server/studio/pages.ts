import { BRAND } from '../../shared/brand.ts';
import copy from '../../shared/studio-zh.json' with { type: 'json' };
import { html } from 'hono/html';
import type { Account } from './accounts.ts';

const style = `
*{box-sizing:border-box} body{margin:0;background:#111214;color:#f7f8fa;font:15px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}
main{min-height:100svh;display:grid;place-items:center;padding:32px 18px;background:radial-gradient(ellipse at 45% -20%,#2c313e,transparent 65%)}
section{width:min(100%,420px);background:#1b1d21;border:1px solid #37393f;box-shadow:0 22px 85px #0004;border-radius:22px;padding:36px}
h1{font-size:27px;margin:26px 0 18px}h2{font-size:17px;margin:0 0 14px}a{color:#d9ddff;text-decoration:none}
header,.row{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
b{font-size:19px;display:flex;align-items:center;gap:10px}i{display:grid;place-items:center;background:#dcf7ac;color:#192115;border-radius:11px;width:35px;height:35px;font-style:normal;font-size:15px}
label{display:block;margin:12px 0 6px;color:#d5d7de;font-size:14px}
input,button{font:inherit;border-radius:10px;padding:12px 14px;color:inherit}
input{width:100%;background:#121316;border:1px solid #393c43;outline:none}input:focus{border-color:#bce092}
button{background:#e2f8b8;color:#192115;border:0;cursor:pointer;font-weight:600}button:hover{filter:brightness(.9)}
.primary{width:100%;margin:24px 0 5px}p,small{color:#a2a6af;font-size:13px}p{margin:14px 0 0}
.alert{color:#ffb299}.success{color:#d4f5ae}.workspace{width:min(100%,680px);min-width:0}
article{border-top:1px solid #383b42;padding:22px 0 6px;margin-top:18px;overflow-wrap:anywhere}.row form{margin:0}.row button,header button{padding:8px 14px;font-size:14px}
.subtle{color:#ddd;background:#35383f}summary{cursor:pointer}details{margin-top:14px}
@media(max-width:510px){section{padding:24px}main{grid-template-columns:100%}}
`;
const mark = html`<b><i>▶</i>${BRAND.displayName}</b>`;
const password = (label: string, field = 'password') => html`<label>${label}
<input required name="${field}" type="password" minlength="12" maxlength="128" placeholder="${copy.length}" autocomplete="new-password"></label>`;
const username = html`<label>${copy.account}<input required name="name" maxlength="40" autocomplete="username" placeholder="${copy.nameHint}"></label>`;
const current = html`<input required name="current" type="password" maxlength="128" autocomplete="current-password" placeholder="${copy.passwordHint}">`;
const page = (title: string, body: unknown) => html`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · ${BRAND.displayName}</title><style>${style}</style></head>
<body><main>${body}</main></body></html>`;

export function loginPage(error = false) {
  return page(copy.login, html`<section>${mark}<h1>${copy.entry}</h1>
    <form action="/studio/login" method="post">${username}<label>${copy.password}${current}</label>
    ${error ? html`<p class="alert" role="alert">${copy.retry}</p>` : ''}
    <button class="primary">${copy.login}</button></form><p>${copy.help}</p></section>`);
}
export function accountPage(me: Account, members: Account[], result?: string) {
  const id = (value: string) => html`<input type="hidden" name="id" value="${value}">`;
  return page(copy.manage, html`<section class="workspace">
    <header>${mark}<a href="/">${copy.back}</a><form method="post" action="/studio/logout"><button class="subtle">${copy.logout}</button></form></header>
    <h1>${me.name} <small>${me.owner ? copy.owner : copy.personal}</small></h1>
    ${result === 'ok' ? html`<p class="success">${copy.saved}</p>` : result === 'failed' ? html`<p class="alert">${copy.failed}</p>` : ''}
    <details><summary>${copy.change}</summary><form method="post" action="/studio/password">${id(me.id)}
      <label>${copy.current}${current}</label>${password(copy.newPassword)}<button class="primary">${copy.signAgain}</button></form></details>
    ${me.owner ? html`<article><h2>${copy.add}</h2><form method="post" action="/studio/add">${username}
      <small>${copy.allowed}</small>${password(copy.initial)}
      <button class="primary">${copy.submit}</button></form><p>${copy.details}</p></article>
      ${members.filter(u => !u.owner).map(u => html`<article><div class="row"><strong>${u.name} · ${u.enabled ? copy.enabled : copy.disabled}</strong>
        <form method="post" action="/studio/status">${id(u.id)}<button class="subtle" name="enabled" value="${u.enabled ? '0' : '1'}">${u.enabled ? copy.disable : copy.enable}</button></form></div>
        <details><summary>${copy.reset}</summary><form method="post" action="/studio/password">${id(u.id)}${password(copy.newPassword)}
        <button class="primary">${copy.confirm}</button></form></details></article>`)}` : ''}
  </section>`);
}
