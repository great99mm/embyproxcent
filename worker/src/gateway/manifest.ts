import {DOMParser, XMLSerializer, type Element} from '@xmldom/xmldom';
import {check} from '../shared/base';
import {publicUrl} from '../shared/network';
import {issue, type DispatchClaimV2} from '../shared/crypto';

export const isManifest = (url: URL) => /\.(?:m3u8?|mpd)$/i.test(url.pathname);
type Link = (raw: string, manifest?: boolean, slots?: string[]) => Promise<string>;
async function hls(text: string, vars: Record<string, string>, link: Link) {
  check(text.trimStart().startsWith('#EXTM3U'), 'HLS 清单无效', 502);
  let variant = false;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-DEFINE:')) {
      const name = /\bNAME="([^"]+)"/.exec(line)?.[1],
        value = /\bVALUE="([^"]*)"/.exec(line)?.[1];
      if (name && value !== undefined) vars[name] = value;
      continue;
    }
    const expand = (s: string) =>
      s.replace(/\{\$([\w-]+)\}/g, (_, k) => {
        check(Object.hasOwn(vars, k), '未知 HLS 变量', 502);
        return vars[k];
      });
    if (!line.startsWith('#')) {
      lines[i] = await link(expand(line), variant);
      variant = false;
      continue;
    }
    if (line.startsWith('#EXT-X-STREAM-INF:')) variant = true;
    const nested = /^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF|RENDITION-REPORT):/.test(line);
    for (const m of line.matchAll(/(?:^|[,:])URI="([^"]+)"/g)) {
      if (m[1].startsWith('data:')) continue;
      lines[i] = lines[i].replace(
        'URI="' + m[1] + '"',
        'URI="' + (await link(expand(m[1]), nested)) + '"',
      );
    }
  }
  return lines.join('\n');
}
const children = (el: Element) =>
  Array.from(el.childNodes).filter((v): v is Element => v.nodeType === 1);
async function dash(text: string, root: string, link: Link) {
  check(!/<!DOCTYPE|<!ENTITY/i.test(text), '不支持带实体的 DASH 文档', 502);
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  check(doc.documentElement?.localName === 'MPD', 'DASH 清单无效', 502);
  async function walk(el: Element, base: string, id = '', bandwidth = '') {
    const sub = children(el),
      baseElement = sub.find((e) => e.localName === 'BaseURL');
    if (baseElement) base = publicUrl(baseElement.textContent || '', base).href;
    if (el.localName === 'Representation') {
      id = el.getAttribute('id') || '';
      bandwidth = el.getAttribute('bandwidth') || '';
    }
    for (const attr of ['media', 'initialization', 'sourceURL', 'index']) {
      const raw = el.getAttribute(attr);
      if (!raw) continue;
      const slots: string[] = [];
      const target = raw.replace(/\$([^$]*)\$/g, (_, token: string) => {
        if (!token) return '$';
        if (token === 'RepresentationID') {
          check(/^[\w.-]+$/.test(id), '无效的表示层标识', 502);
          return id;
        }
        if (token === 'Bandwidth') {
          check(/^\d+$/.test(bandwidth), '无效的表示层带宽', 502);
          return bandwidth;
        }
        check(
          /^(Number|Time|SubNumber)(%0[1-9]\d?[diuoxX])?$/.test(token) && slots.length < 16,
          'DASH 模板变量无效',
          502,
        );
        const index = slots.push('$' + token + '$') - 1;
        return 'epdashslot' + index + 'x';
      });
      el.setAttribute(attr, await link(publicUrl(target, base).href, false, slots));
    }
    // 将继承的模板下推到表示层，才能绑定 RepresentationID 与 Bandwidth。
    const template = sub.find((e) => e.localName === 'SegmentTemplate');
    const groups = sub.filter((e) =>
      ['Representation', 'AdaptationSet', 'Period'].includes(e.localName || ''),
    );
    if (template && groups.length) {
      for (const group of groups) {
        const local = children(group).find((e) => e.localName === 'SegmentTemplate');
        if (!local) group.appendChild(template.cloneNode(true));
        else {
          for (const a of Array.from(template.attributes))
            if (!local.hasAttribute(a.name)) local.setAttribute(a.name, a.value);
          if (!local.firstChild)
            for (const c of Array.from(template.childNodes)) local.appendChild(c.cloneNode(true));
        }
      }
      el.removeChild(template);
    }
    for (const child of children(el)) {
      if (child.localName === 'BaseURL') {
        if (
          el.localName === 'Representation' &&
          !children(el).some((e) => ['SegmentTemplate', 'SegmentList'].includes(e.localName || ''))
        )
          child.textContent = await link(base);
        else el.removeChild(child);
      } else await walk(child, base, id, bandwidth);
    }
  }
  await walk(doc.documentElement, root);
  return new XMLSerializer().serializeToString(doc);
}
// 子清单继承最初签发时间、客户端绑定与过期时间，不允许递归刷新有效期。
export async function manifest(
  text: string,
  url: URL,
  claim: DispatchClaimV2,
  secret: string,
  origin: string,
) {
  let budget = 4 * 1024 * 1024;
  const vars = {...claim.vars};
  const link: Link = async (raw, nested = false, slots = []) => {
    const target = publicUrl(raw, url.href);
    const kind = nested || isManifest(target) ? 'Manifest' : 'Media';
    const depth = claim.depth + Number(kind === 'Manifest');
    check(depth <= 3, '清单嵌套超过三层', 502);
    const token = await issue(secret, {
      ...claim,
      url: target.href,
      kind,
      depth,
      slots,
      vars: kind === 'Manifest' ? vars : {},
    });
    budget -= token.length;
    check(budget >= 0, '清单重写结果过大', 502);
    return origin + '/_ep/w/' + token + slots.map((v, i) => '/v' + i + '-' + v).join('');
  };
  return text.trimStart().startsWith('<') ? dash(text, url.href, link) : hls(text, vars, link);
}
export function expandSlots(claim: DispatchClaimV2, tail: string) {
  let raw = claim.url;
  const values = tail ? tail.slice(1).split('/') : [];
  check(values.length === claim.slots.length, '分片参数数量错误', 403);
  claim.slots.forEach((slot, i) => {
    const prefix = 'v' + i + '-',
      part = values[i],
      value = part.slice(prefix.length);
    const pattern = slot.endsWith('x$')
      ? /^[0-9a-f]{1,20}$/
      : slot.endsWith('X$')
        ? /^[0-9A-F]{1,20}$/
        : slot.endsWith('o$')
          ? /^[0-7]{1,22}$/
          : /^\d{1,20}$/;
    check(part.startsWith(prefix) && pattern.test(value), '分片序号无效', 403);
    raw = raw.replaceAll('epdashslot' + i + 'x', value);
  });
  const url = publicUrl(raw);
  check(url.origin === new URL(claim.url).origin, '分片来源错误', 403);
  return url.href;
}
