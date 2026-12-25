//! Writing a file that holds a bearer token: readable by this user only, and
//! replaced whole or not at all.

use std::fs;
use std::io::{self, Write};
use std::path::Path;

/// Written beside the old file and moved over it, so a crash or a full disk
/// leaves one or the other complete.
pub fn replace(path: &Path, contents: &[u8]) -> io::Result<()> {
    // Through a link, for a file kept elsewhere: the link itself stays.
    let path = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut next = path.clone().into_os_string();
    next.push(format!(".{}.tmp", std::process::id()));
    let next = Path::new(&next);
    // One that a crash left behind may be readable by others, or a link.
    let _ = fs::remove_file(next);
    let written = write_new(next, contents).and_then(|()| fs::rename(next, &path));
    if written.is_err() {
        let _ = fs::remove_file(next);
    }
    written
}

fn write_new(path: &Path, contents: &[u8]) -> io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(contents)?;
    file.sync_all()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_the_file_whole_and_leaves_nothing_behind() {
        let dir = std::env::temp_dir().join(format!("clipsync-private-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("tray.json");
        replace(&path, b"old").unwrap();
        // Another name for the same bytes: writing in place would change them.
        fs::hard_link(&path, dir.join("before")).unwrap();
        replace(&path, b"new").unwrap();
        assert_eq!(fs::read(dir.join("before")).unwrap(), b"old");
        assert_eq!(fs::read(&path).unwrap(), b"new");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        fs::remove_dir_all(&dir).unwrap();
    }
}
