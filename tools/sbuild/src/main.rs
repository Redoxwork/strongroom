//! Mirrors the post-build spec processing of `stellar contract build` (stellar-cli v30):
//! inject cliver meta, shake unused spec entries, dedup, reduce names, rewrite contractspecv0.
use soroban_spec::shaking::{self, Model};
use std::collections::HashSet;
use stellar_xdr::{Limited, Limits, ReadXdr, ScMetaEntry, ScMetaV0, ScSpecEntry, WriteXdr};

const CLIVER: &str = "30.1.0";

fn leb(mut n: usize, out: &mut Vec<u8>) {
    loop {
        let mut b = (n & 0x7f) as u8;
        n >>= 7;
        if n != 0 { b |= 0x80; }
        out.push(b);
        if n == 0 { break; }
    }
}

fn custom_section(name: &str, data: &[u8]) -> Vec<u8> {
    let mut body = Vec::new();
    leb(name.len(), &mut body);
    body.extend_from_slice(name.as_bytes());
    body.extend_from_slice(data);
    let mut s = vec![0u8];
    leb(body.len(), &mut s);
    s.extend(body);
    s
}

/// Returns wasm without any custom section called `name`, plus the concatenated data of those sections.
fn strip_custom(wasm: &[u8], name: &str) -> (Vec<u8>, Vec<u8>) {
    let mut out = wasm[..8].to_vec();
    let mut removed = Vec::new();
    for p in wasmparser::Parser::new(0).parse_all(wasm) {
        let p = p.unwrap();
        if let Some((id, range)) = p.as_section() {
            let raw = &wasm[range.start as usize..range.end as usize];
            // reconstruct header: id byte + leb size precede range
            let mut hdr = vec![id];
            leb(raw.len(), &mut hdr);
            if let wasmparser::Payload::CustomSection(c) = &p {
                if c.name() == name {
                    removed.extend_from_slice(c.data());
                    continue;
                }
            }
            out.extend(hdr);
            out.extend_from_slice(raw);
        }
    }
    (out, removed)
}

fn read_all<T: ReadXdr>(data: &[u8]) -> Vec<T> {
    let mut r = Limited::new(std::io::Cursor::new(data), Limits::none());
    T::read_xdr_iter(&mut r).map(|e| e.unwrap()).collect()
}

fn write_all<T: WriteXdr>(items: &[T]) -> Vec<u8> {
    let mut v = Vec::new();
    for i in items { v.extend(i.to_xdr(Limits::none()).unwrap()); }
    v
}

fn main() {
    let path = std::env::args().nth(1).expect("usage: sbuild <file.wasm>");
    let wasm = std::fs::read(&path).unwrap();

    // 1. inject cliver meta (appended, like wasm_gen::write_custom_section)
    let cliver = ScMetaEntry::ScMetaV0(ScMetaV0 {
        key: "cliver".try_into().unwrap(),
        val: CLIVER.try_into().unwrap(),
    });
    let mut wasm = wasm;
    wasm.extend(custom_section("contractmetav0", &write_all(&[cliver])));

    // 2. read meta + spec
    let (_, meta_raw) = strip_custom(&wasm, "contractmetav0");
    let meta: Vec<ScMetaEntry> = read_all(&meta_raw);
    let (without_spec, spec_raw) = strip_custom(&wasm, "contractspecv0");
    let spec: Vec<ScSpecEntry> = read_all(&spec_raw);
    let model = shaking::model_for_meta(&meta);
    eprintln!("model={model:?} entries_before={}", spec.len());

    let entries = if model == Model::None {
        spec
    } else {
        let markers = shaking::find_all(&wasm);
        let mut seen = HashSet::new();
        let mut kept: Vec<ScSpecEntry> = shaking::filter(spec, &markers, model)
            .filter(|e| seen.insert(e.to_xdr(Limits::none()).unwrap()))
            .collect();
        if model == Model::References {
            kept = soroban_spec::reduce::reduce(&kept).expect("reduce").into_entries().collect();
        }
        kept
    };
    eprintln!("entries_after={}", entries.len());

    let mut out = without_spec;
    out.extend(custom_section("contractspecv0", &write_all(&entries)));
    std::fs::write(&path, out).unwrap();
    eprintln!("wrote {path}");
}
