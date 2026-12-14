use std::path::Path;
use std::process::{Command, Output};

const WARNING: &str = "warning: WHALE_SIGNER_PASSPHRASE can leak through inherited environments. Prefer a private file or descriptor.";

fn signer(command: &str, keystore: &Path) -> Command {
    let mut cli = Command::new(env!("CARGO_BIN_EXE_whale-signer"));
    cli.env_clear().args([command, "--keystore"]).arg(keystore);
    cli
}

fn init(keystore: &Path) -> Output {
    let mut cli = signer("init", keystore);
    #[cfg(unix)]
    cli.env(
        "WHALE_SIGNER_PASSPHRASE_FILE",
        keystore.with_extension("unlock"),
    );
    #[cfg(not(unix))]
    cli.env("WHALE_SIGNER_PASSPHRASE", "correct horse battery");
    cli.output().expect("run whale-signer")
}

#[cfg(unix)]
#[test]
fn init_creates_a_keystore_only_its_owner_can_read_and_never_overwrites_one() {
    use std::os::unix::fs::PermissionsExt;
    let keystore = std::env::temp_dir().join(format!(
        "whale-signer-{}-init.keystore.json",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&keystore);
    let unlock = keystore.with_extension("unlock");
    write_unlock(&unlock);
    let first = init(&keystore);
    assert!(first.status.success());
    assert!(first.stderr.is_empty());
    let mode = std::fs::metadata(&keystore).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600, "the keystore mode is {mode:o}");
    let written = std::fs::read(&keystore).unwrap();
    let second = init(&keystore);
    std::fs::remove_file(unlock).unwrap();
    assert_eq!(second.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&second.stderr).contains("already exists"));
    assert_eq!(std::fs::read(&keystore).unwrap(), written);
    let _ = std::fs::remove_file(&keystore);
}

#[cfg(not(unix))]
#[test]
fn init_warns_that_the_keystore_inherits_its_directory_permissions() {
    let keystore = std::env::temp_dir().join(format!(
        "whale-signer-{}-init-warning.keystore.json",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&keystore);
    let output = init(&keystore);
    assert!(output.status.success());
    assert_eq!(
        String::from_utf8_lossy(&output.stderr).trim_end(),
        format!(
            "warning: this platform has no Unix file modes, so the keystore inherits the permissions of its directory\n{WARNING}"
        )
    );
    let _ = std::fs::remove_file(&keystore);
}

#[cfg(unix)]
const SECRET: &str = "disposable drill input";

#[cfg(unix)]
fn write_unlock(path: &Path) {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(path)
        .unwrap();
    writeln!(file, "{SECRET}").unwrap();
}

#[cfg(unix)]
#[test]
fn offline_restore_matches_public_identities_and_signs_a_challenge() {
    use std::fs;
    use std::os::unix::fs::DirBuilderExt;
    use whale_signer::{keystore, solana};

    let dir = std::env::temp_dir().join(format!("whale-restore-{}", std::process::id()));
    fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let original = dir.join("original.json");
    let backup = dir.join("backup");
    let restored = dir.join("restored.json");
    let unlock = original.with_extension("unlock");
    write_unlock(&unlock);
    let created = init(&original);
    assert!(created.status.success() && created.stderr.is_empty());
    assert!(!String::from_utf8_lossy(&created.stdout).contains(SECRET));
    let public: serde_json::Value = serde_json::from_slice(&fs::read(&original).unwrap()).unwrap();
    fs::copy(&original, &backup).unwrap();
    fs::remove_file(original).unwrap();
    fs::copy(backup, &restored).unwrap();
    let sealed = serde_json::from_slice(&fs::read(&restored).unwrap()).unwrap();
    let keys = keystore::open(&sealed, SECRET).unwrap();
    assert!(public["evmAddress"] == keystore::evm_address(&keys.evm));
    assert!(public["bitcoinPublicKey"] == keystore::bitcoin_public_key(&keys.evm));
    assert!(public["solanaAddress"] == keystore::solana_address(&keys.solana));
    let mut verifier = [0; 32];
    bs58::decode(public["solanaAddress"].as_str().unwrap())
        .onto(&mut verifier)
        .unwrap();
    let challenge = b"whale offline restore drill";
    let signature = solana::sign(challenge, &keys.solana).unwrap();
    solana::verify(challenge, &verifier, &signature).unwrap();

    #[cfg(target_os = "linux")]
    {
        let result = signer("upgrade", &restored)
            .env("WHALE_SIGNER_PASSPHRASE_FD", "0")
            .stdin(fs::File::open(&unlock).unwrap())
            .output()
            .unwrap();
        assert!(result.status.success() && result.stderr.is_empty());
        assert!(!String::from_utf8_lossy(&result.stdout).contains(SECRET));
    }
    fs::remove_dir_all(dir).unwrap();
}

#[cfg(unix)]
#[test]
fn unlock_errors_and_fallback_warning_do_not_echo_input() {
    use std::os::unix::fs::PermissionsExt;
    let path = std::env::temp_dir().join(format!("whale-unlock-{}", std::process::id()));
    write_unlock(&path);
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
    let mut cli = signer("init", &path.with_extension("json"));
    cli.env("WHALE_SIGNER_PASSPHRASE", "too-short");
    let fallback = cli.output().unwrap();
    assert!(fallback.status.code() == Some(2) && fallback.stdout.is_empty());
    let error = String::from_utf8_lossy(&fallback.stderr);
    assert!(error.starts_with(WARNING) && !error.contains("too-short"));
    let denied = cli
        .env("WHALE_SIGNER_PASSPHRASE_FILE", &path)
        .output()
        .unwrap();
    assert!(denied.status.code() == Some(2) && denied.stdout.is_empty());
    let error = String::from_utf8_lossy(&denied.stderr);
    assert!(
        error.contains("owner-only") && !error.contains(SECRET) && !error.contains("too-short")
    );

    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    std::fs::write(&path, "short-file").unwrap();
    let invalid = cli.output().unwrap();
    std::fs::remove_file(path).unwrap();
    assert!(invalid.status.code() == Some(2) && invalid.stdout.is_empty());
    let error = String::from_utf8_lossy(&invalid.stderr);
    assert!(
        error.contains("at least") && !error.contains("short-file") && !error.contains(WARNING)
    );
}
