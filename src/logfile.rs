use crate::config::Log;
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tracing_subscriber::fmt::MakeWriter;

struct Files {
    dir: PathBuf,
    active: File,
    size: u64,
    limit: u64,
    backups: usize,
    _lock: File,
}
fn path(dir: &Path, i: usize) -> PathBuf {
    dir.join(if i == 0 {
        "proxy.log".into()
    } else {
        format!("proxy.log.{i}")
    })
}
fn open(dir: &Path) -> io::Result<File> {
    OpenOptions::new()
        .append(true)
        .create(true)
        .open(path(dir, 0))
}
impl Files {
    fn new(dir: &Path, limit: u64, backups: usize) -> io::Result<Self> {
        fs::create_dir_all(dir)?;
        let lock = File::create(dir.join(".proxy-log.lock"))?;
        lock.try_lock().map_err(io::Error::other)?;
        // 配置调小或之前异常退出时，先处理旧归档，再接收新日志。
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            let i = if name == "proxy.log" {
                0
            } else if let Some(s) = name.strip_prefix("proxy.log.")
                && s.bytes().all(|b| b.is_ascii_digit())
            {
                s.parse().unwrap_or(usize::MAX)
            } else {
                continue;
            };
            if i > backups || entry.path() != path(dir, i) {
                fs::remove_file(entry.path())?;
            } else if entry.metadata()?.len() > limit {
                OpenOptions::new()
                    .write(true)
                    .open(entry.path())?
                    .set_len(limit)?;
            }
        }
        let active = open(dir)?;
        Ok(Self {
            dir: dir.into(),
            size: active.metadata()?.len(),
            active,
            limit,
            backups,
            _lock: lock,
        })
    }
    fn append(&mut self, buf: &[u8]) -> io::Result<()> {
        let count = (buf.len() as u64).min(self.limit);
        if self.size + count > self.limit {
            // rename 覆盖最旧归档，轮转过程中也不会额外复制日志内容。
            for i in (1..=self.backups).rev() {
                let prev = path(&self.dir, i - 1);
                if prev.try_exists()? {
                    fs::rename(prev, path(&self.dir, i))?;
                }
            }
            self.active = open(&self.dir)?;
            self.active.set_len(0)?;
            self.size = 0;
        }
        let count = count as usize;
        if buf.len() > count && count > 0 {
            self.write_counted(&buf[..count - 1])?;
            self.write_counted(b"\n")
        } else {
            self.write_counted(&buf[..count])
        }
    }
    // 即使写到一半遇到磁盘错误，下次轮转仍使用已落入文件的实际字节数。
    fn write_counted(&mut self, mut buf: &[u8]) -> io::Result<()> {
        while !buf.is_empty() {
            match self.active.write(buf) {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(n) => {
                    self.size += n as u64;
                    buf = &buf[n..];
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }
}
#[derive(Clone)]
pub struct LogWriter(Arc<Mutex<Files>>);
impl<'a> MakeWriter<'a> for LogWriter {
    type Writer = Self;
    fn make_writer(&'a self) -> Self {
        self.clone()
    }
}
impl Write for LogWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0
            .lock()
            .map_err(|_| io::Error::other("日志锁不可用"))?
            .append(buf)?;
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
pub fn init(c: &Log) -> anyhow::Result<()> {
    let per = c.max_total_mb * 1024 * 1024 / (1 + c.max_backups as u64);
    tracing_subscriber::fmt()
        .with_max_level(c.level.parse::<tracing::Level>()?)
        .with_ansi(false)
        .with_writer(LogWriter(Arc::new(Mutex::new(Files::new(
            &c.dir,
            per,
            c.max_backups,
        )?))))
        .init();
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn filters_configured_level() {
        let tmp = tempfile::tempdir().unwrap();
        let writer = LogWriter(Arc::new(Mutex::new(
            Files::new(tmp.path(), 4096, 0).unwrap(),
        )));
        let level = Log {
            level: "warn".into(),
            ..Default::default()
        }
        .level
        .parse::<tracing::Level>()
        .unwrap();
        let logger = tracing_subscriber::fmt()
            .with_max_level(level)
            .with_writer(writer)
            .finish();
        tracing::subscriber::with_default(logger, || {
            tracing::info!("低等级");
            tracing::warn!("保留此条");
        });
        let text = fs::read_to_string(path(tmp.path(), 0)).unwrap();
        assert!(!text.contains("低等级"));
        assert!(text.contains("保留此条"));
    }
    #[test]
    fn bound() {
        let t = tempfile::tempdir().unwrap();
        for i in 0..10 {
            fs::write(path(t.path(), i), [0; 500]).unwrap();
        }
        let mut f = Files::new(t.path(), 200, 4).unwrap();
        for n in [1, 99, 201, 40, 1000].into_iter().cycle().take(200) {
            f.append(&vec![0; n]).unwrap();
            let active = fs::read(path(t.path(), 0)).unwrap();
            assert_eq!(f.size, active.len() as u64);
            if n > 200 {
                assert_eq!(active.last(), Some(&b'\n'));
            }
            assert!(
                fs::read_dir(t.path())
                    .unwrap()
                    .map(|e| e.unwrap().metadata().unwrap().len())
                    .sum::<u64>()
                    <= 1000
            );
        }
    }
}
