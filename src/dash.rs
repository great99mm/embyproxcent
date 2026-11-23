use crate::{
    cap::{self, Headers, Kind},
    rewrite::Rewrite,
};
use anyhow::{Context, Result, bail, ensure};
use quick_xml::{
    Reader, Writer,
    events::{BytesEnd, BytesStart, BytesText, Event},
};
use std::{collections::BTreeMap, io::Cursor};
use url::Url;
#[derive(Clone, Default)]
struct Node {
    name: String,
    attrs: BTreeMap<String, String>,
    children: Vec<Node>,
    text: String,
}
impl Node {
    fn local(&self) -> &str {
        self.name.rsplit(':').next().unwrap()
    }
    fn cost(&self) -> usize {
        128 + self.name.len()
            + self.text.len()
            + self
                .attrs
                .iter()
                .map(|(k, v)| 64 + k.len() + v.len())
                .sum::<usize>()
            + self.children.iter().map(Node::cost).sum::<usize>()
    }
    fn emit(&self, w: &mut Writer<Cursor<Vec<u8>>>) -> Result<()> {
        let mut start = BytesStart::new(&self.name);
        for (k, v) in &self.attrs {
            start.push_attribute((k.as_str(), v.as_str()));
        }
        if self.text.is_empty() && self.children.is_empty() {
            w.write_event(Event::Empty(start))?;
            return Ok(());
        }
        w.write_event(Event::Start(start))?;
        w.write_event(Event::Text(BytesText::new(&self.text)))?;
        for n in &self.children {
            n.emit(w)?;
        }
        w.write_event(Event::End(BytesEnd::new(&self.name)))?;
        Ok(())
    }
}
fn parse(text: &str) -> Result<Node> {
    let mut r = Reader::from_str(text);
    r.config_mut().expand_empty_elements = true;
    let mut stack = vec![Node::default()];
    let mut count = 0;
    loop {
        match r.read_event()? {
            Event::Start(s) => {
                count += 1;
                ensure!(count < 150000 && stack.len() < 64, "DASH 结构超限");
                let mut n = Node {
                    name: String::from_utf8(s.name().as_ref().to_vec())?,
                    ..Default::default()
                };
                for a in s.attributes() {
                    let a = a?;
                    n.attrs.insert(
                        String::from_utf8(a.key.as_ref().to_vec())?,
                        a.decode_and_unescape_value(r.decoder())?.into_owned(),
                    );
                }
                stack.push(n);
            }
            Event::End(_) => {
                ensure!(stack.len() > 1, "XML 结束标签错误");
                let n = stack.pop().unwrap();
                stack.last_mut().unwrap().children.push(n);
            }
            Event::Text(t) => stack.last_mut().unwrap().text.push_str(&t.xml_content()?),
            Event::CData(t) => stack.last_mut().unwrap().text.push_str(&t.decode()?),
            Event::GeneralRef(t) => {
                let entity = format!("&{};", t.decode()?);
                stack
                    .last_mut()
                    .unwrap()
                    .text
                    .push_str(&quick_xml::escape::unescape(&entity)?);
            }
            Event::DocType(_) => bail!("不支持 XML DTD"),
            Event::Eof => break,
            _ => {}
        }
    }
    ensure!(
        stack.len() == 1 && stack[0].children.len() == 1,
        "MPD 根节点无效"
    );
    let n = stack.pop().unwrap().children.pop().unwrap();
    ensure!(n.local() == "MPD", "需要 MPD 根节点");
    Ok(n)
}
fn addressing(n: &Node) -> bool {
    matches!(n.local(), "SegmentTemplate" | "SegmentList" | "SegmentBase")
}
// 同类型地址继承父属性。子层声明的同名子元素（包括整个 SegmentURL 列表）成组覆盖。
fn merged(parent: Option<&Node>, mut child: Node) -> Node {
    if let Some(p) = parent
        && p.local() == child.local()
    {
        for (k, v) in &p.attrs {
            child.attrs.entry(k.clone()).or_insert_with(|| v.clone());
        }
        let overrides = child
            .children
            .iter()
            .map(Node::local)
            .collect::<std::collections::HashSet<_>>();
        let inherited = p
            .children
            .iter()
            .filter(|x| !overrides.contains(x.local()))
            .cloned()
            .collect::<Vec<_>>();
        child.children.splice(..0, inherited);
    }
    child
}
struct Dash<'a, 'b> {
    rw: &'a mut Rewrite<'b>,
    h: &'a Headers,
    clone_budget: usize,
}
impl Dash<'_, '_> {
    fn reserve(&mut self, bytes: usize) -> Result<()> {
        self.clone_budget = self
            .clone_budget
            .checked_sub(bytes)
            .context("DASH 继承展开超限")?;
        Ok(())
    }
    fn segments(&mut self, n: &mut Node, base: &Url, id: &str, bw: &str) -> Result<()> {
        let keys: &[&str] = match n.local() {
            "SegmentTemplate" => &["media", "index", "initialization", "bitstreamSwitching"],
            "SegmentURL" => &["media", "index"],
            "Initialization" | "RepresentationIndex" | "BitstreamSwitching" => &["sourceURL"],
            _ => &[],
        };
        let templated = n.local() == "SegmentTemplate";
        for k in keys {
            if let Some(v) = n.attrs.get_mut(*k) {
                let (raw, slots) = if templated {
                    cap::template(v, id, bw)?
                } else {
                    (v.clone(), vec![])
                };
                let u = base.join(&raw)?;
                ensure!(
                    !u.host_str().unwrap_or("").contains(cap::MARK),
                    "动态模板主机无效"
                );
                *v = self.rw.route(base, &raw, Kind::Media, self.h, slots)?;
            }
        }
        for c in &mut n.children {
            self.segments(c, base, id, bw)?;
        }
        Ok(())
    }
    fn walk(
        &mut self,
        n: &mut Node,
        base: &Url,
        parent: Option<&Node>,
        had_base: bool,
    ) -> Result<()> {
        let own = n
            .children
            .iter()
            .find(|c| c.local() == "BaseURL")
            .map(|c| base.join(c.text.trim()))
            .transpose()?;
        let has_base = had_base || own.is_some();
        let base = own.as_ref().unwrap_or(base);
        n.children.retain(|c| c.local() != "BaseURL");
        let own_address = if let Some(i) = n.children.iter().position(addressing) {
            if let Some(p) = parent {
                self.reserve(p.cost())?;
            }
            Some(merged(parent, n.children.remove(i)))
        } else {
            None
        };
        let current = own_address.as_ref().or(parent);
        if n.local() == "Representation" {
            let id = n.attrs.get("id").map(String::as_str).unwrap_or("");
            let bw = n.attrs.get("bandwidth").map(String::as_str).unwrap_or("");
            if has_base {
                let mut b = Node {
                    name: n
                        .name
                        .rsplit_once(':')
                        .map(|(p, _)| format!("{p}:BaseURL"))
                        .unwrap_or_else(|| "BaseURL".into()),
                    ..Default::default()
                };
                b.text = self
                    .rw
                    .route(base, base.as_str(), Kind::Media, self.h, vec![])?;
                n.children.insert(0, b);
            }
            if let Some(p) = current {
                self.reserve(p.cost())?;
                let mut a = p.clone();
                self.segments(&mut a, base, id, bw)?;
                n.children.push(a);
            }
        }
        for c in &mut n.children {
            match c.local() {
                "Period" | "AdaptationSet" | "Representation" => {
                    self.walk(c, base, current, has_base)?
                }
                "Location" => {
                    c.text = self
                        .rw
                        .route(base, c.text.trim(), Kind::Manifest, self.h, vec![])?
                }
                "UTCTiming"
                    if c.attrs
                        .get("schemeIdUri")
                        .is_some_and(|s| s.contains(":http-")) =>
                {
                    if let Some(v) = c.attrs.get_mut("value") {
                        *v = self.rw.route(base, v, Kind::Media, self.h, vec![])?;
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }
}
pub fn rewrite(rw: &mut Rewrite<'_>, base: &Url, text: &str, h: &Headers) -> Result<String> {
    let mut root = parse(text)?;
    let clone_budget = rw.budget.saturating_mul(4);
    Dash {
        rw,
        h,
        clone_budget,
    }
    .walk(&mut root, base, None, false)?;
    let mut out = Writer::new(Cursor::new(Vec::new()));
    root.emit(&mut out)?;
    Ok(String::from_utf8(out.into_inner().into_inner())?)
}
