//! The one parse behind every optional listener's port setting.

/// Read a port setting. Unset or blank: no listener. A value that is not a
/// port, `0`, or a port another listener already has stops the boot: one
/// port has one meaning. `taken` pairs each port in use with its name.
pub(crate) fn parse(
    setting: &str,
    value: Option<&str>,
    taken: &[(u16, &str)],
) -> Result<Option<u16>, String> {
    let Some(value) = value.map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    let port = value
        .parse::<u16>()
        .ok()
        .filter(|p| *p != 0)
        .ok_or_else(|| format!("{setting} must be a port number, not `{value}`"))?;
    if let Some((_, name)) = taken.iter().find(|(p, _)| *p == port) {
        return Err(format!("{setting} must differ from {name}"));
    }
    Ok(Some(port))
}

#[cfg(test)]
mod tests {
    use super::parse;

    #[test]
    fn a_refusal_names_the_setting_and_the_clash() {
        let taken = [(10255, "the gateway port")];
        assert_eq!(parse("S", Some(" 10256 "), &taken), Ok(Some(10256)));
        assert_eq!(
            parse("S", Some("x"), &taken),
            Err("S must be a port number, not `x`".to_string())
        );
        assert_eq!(
            parse("S", Some("10255"), &taken),
            Err("S must differ from the gateway port".to_string())
        );
    }
}
