//! Reads that are not reads: a `GET` that runs code or changes data.
//!
//! Almost everywhere a `GET` or a `HEAD` only reads, and the gateway leans
//! on that twice. The answer of an approved read is given again to the same
//! call for a while, with no second send. And a command a person approved
//! on a read may only read. Both would be wrong for a `GET` that acts: the
//! first would answer a second run of it with the first run's success, the
//! second would let it through under an approval of something harmless.
//!
//! A few services have such a `GET`. They are the apps the permission
//! catalog marks `getCanWrite`
//! (`packages/api/src/apps/app-permissions/types.ts`), and each is listed
//! here with the same reason:
//!
//! - AWS: the Query API runs any `Action`, deletes included, as a `GET`.
//!   Every request of that API names its `Action` in the query, and no
//!   other AWS API does (S3 and Lambda name what they do in the path). And
//!   an API a customer built on API Gateway (an `execute-api` host) runs
//!   whatever its own code does on a `GET`. An S3 Object Lambda access point
//!   runs a customer's function on one too. And AWS IoT turns a rule's
//!   destination on with `GET /confirmdestination/{token}`.
//! - Salesforce: the Tooling API's `executeAnonymous` runs the Apex in its
//!   query string, and an Apex REST resource (`/services/apexrest/`) runs
//!   whatever its class does on a `GET`. Up to API version 36 the Tooling
//!   API's `runTestsAsynchronous` and `runTestsSynchronous` run Apex tests
//!   on a `GET` too.
//! - Vertex AI: `GET …/datasetVersions/{id}:restore` overwrites the
//!   dataset. Every custom method (`:verb`) on a `GET` is taken as one.
//!
//! Matched by the host alone, whichever credential the call goes out with:
//! a key a person made for one of these hosts reaches the same API.
//!
//! The match is loose on purpose, as [`crate::secret_read`]'s is: taking a
//! read for an action only asks a person once more.

use common::util::strip_port;

/// Whether a `GET` (or a `HEAD`) of `path` on `host` may run code or change
/// data. `path` may carry a query string.
#[must_use]
pub fn read_that_acts(host: &str, path: &str) -> bool {
    let host = strip_port(host).trim_end_matches('.').to_ascii_lowercase();
    let Some(provider) = apps::provider_for_host(&host).map(|(provider, _)| provider) else {
        return false;
    };
    let (path, query) = path.split_once('?').unwrap_or((path, ""));
    match provider {
        "aws" | "aws-role" => aws_acts(&host, path, query),
        "salesforce" => segments(path).any(|s| RUNS_APEX.iter().any(|r| s.eq_ignore_ascii_case(r))),
        "vertex-ai" => segments(path).last().is_some_and(|s| s.contains(':')),
        _ => false,
    }
}

/// The segments of a Salesforce path that run Apex.
const RUNS_APEX: [&str; 4] = [
    "executeAnonymous",
    "apexrest",
    "runTestsAsynchronous",
    "runTestsSynchronous",
];

/// Whether a `GET` on an AWS host acts. `host` is lower case.
fn aws_acts(host: &str, path: &str, query: &str) -> bool {
    match aws_service(host) {
        // Code a customer put behind the host.
        Some("execute-api" | "s3-object-lambda") => true,
        Some("iot") if confirms_a_destination(path) => true,
        _ => names_an_action(query) || names_an_object_lambda(host, path),
    }
}

/// Whether a path of AWS IoT is its `ConfirmTopicRuleDestination`.
fn confirms_a_destination(path: &str) -> bool {
    segments(path)
        .next()
        .is_some_and(|s| s.eq_ignore_ascii_case("confirmdestination"))
}

/// Whether a query string has an `Action` parameter, as every request of
/// the AWS Query API does.
fn names_an_action(query: &str) -> bool {
    query.split('&').any(|pair| {
        let name = pair.split('=').next().unwrap_or(pair);
        percent_encoding::percent_decode_str(name)
            .decode_utf8_lossy()
            .eq_ignore_ascii_case("Action")
    })
}

/// Whether an S3 address names an Object Lambda access point by its alias,
/// in a bucket's place. S3 keeps the ending `--ol-s3` for them, so no bucket
/// has it, but an object can. `host` is lower case.
///
/// The bucket is what stands before S3's own label in the host (`s3`,
/// `s3-fips`, `s3-us-west-2`), and with nothing there it is first in the
/// path. A VPC endpoint puts `bucket.vpce-{id}` between the two.
fn names_an_object_lambda(host: &str, path: &str) -> bool {
    let is_alias = |name: &str| name.to_ascii_lowercase().ends_with("--ol-s3");
    let labels: Vec<&str> = host.split('.').collect();
    let Some(s3) = labels
        .iter()
        .rposition(|label| *label == "s3" || label.starts_with("s3-"))
    else {
        return false;
    };
    let bucket = match &labels[..s3] {
        [bucket @ .., "bucket", endpoint] if endpoint.starts_with("vpce-") => bucket,
        bucket => bucket,
    };
    match bucket {
        [] => segments(path).next().is_some_and(|s| is_alias(&s)),
        [name] => is_alias(name),
        // An alias has no dot in it.
        _ => false,
    }
}

/// The service an AWS host belongs to: the label right before its region, as
/// in `{api}.execute-api.{region}.amazonaws.com`, also through a VPC endpoint
/// (`vpce.amazonaws.com`) and on the dual-stack ending (`api.aws`). Its FIPS
/// name (`execute-api-fips`) is the same service. `host` is lower case.
///
/// Any other label a customer names: a bucket can be called `execute-api`,
/// with dots around it, and its downloads are reads. S3 never puts a bucket's
/// name right before the region.
///
/// A host of AWS in China (`amazonaws.com.cn`) has none: the gateway knows no
/// AWS host there, and such a host is any other host to it.
fn aws_service(host: &str) -> Option<&str> {
    // The longer ending first: the other one ends it.
    let (before, region) = [".vpce.amazonaws.com", ".amazonaws.com", ".api.aws"]
        .iter()
        .find_map(|ending| host.strip_suffix(ending))?
        .rsplit_once('.')?;
    let service = before.rsplit('.').next()?;
    is_a_region(region).then(|| service.strip_suffix("-fips").unwrap_or(service))
}

/// Whether a host's label has the shape of an AWS region: words, then a
/// number (`us-east-1`, `us-gov-west-1`). `s3` and `s3-us-west-2`, the
/// labels S3's older hosts have in that place, do not.
fn is_a_region(label: &str) -> bool {
    let mut parts = label.split('-').rev();
    let number = parts.next().unwrap_or_default();
    let mut words = parts.peekable();
    !number.is_empty()
        && number.bytes().all(|b| b.is_ascii_digit())
        && words.peek().is_some()
        && words.all(|word| !word.is_empty() && word.bytes().all(|b| b.is_ascii_lowercase()))
}

/// The segments of a path, decoded, and split the way the upstream URL
/// parser splits them (`\` reads as `/`). Empty ones are left out, so a
/// trailing slash adds none.
fn segments(path: &str) -> impl Iterator<Item = String> + '_ {
    path.split(['/', '\\']).filter_map(|segment| {
        let segment = percent_encoding::percent_decode_str(segment).decode_utf8_lossy();
        (!segment.is_empty()).then(|| segment.into_owned())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The same cases the API's `readThatActs` answers
    /// (`acting-reads.test.ts`): the MCP `read` tool must not send a `GET`
    /// that acts, and this is the rule it copies.
    #[test]
    fn the_cases_shared_with_the_api_hold() {
        const CASES: &str = include_str!(
            "../../../../../packages/api/src/apps/app-permissions/acting-reads-cases.json"
        );
        #[derive(serde::Deserialize)]
        struct Case {
            host: String,
            path: String,
            acts: bool,
            why: String,
        }
        let cases: Vec<Case> = serde_json::from_str(CASES).expect("parse the shared cases");
        assert!(cases.iter().filter(|case| case.acts).count() > 10);
        assert!(cases.iter().filter(|case| !case.acts).count() > 10);
        for Case {
            host,
            path,
            acts,
            why,
        } in cases
        {
            assert_eq!(read_that_acts(&host, &path), acts, "{why}: {host}{path}");
        }
    }

    /// The gateway may be asked with a port. The API never has one.
    #[test]
    fn a_port_on_the_host_changes_nothing() {
        assert!(read_that_acts(
            "sts.us-east-1.amazonaws.com:443",
            "/?Action=GetCallerIdentity"
        ));
        assert!(read_that_acts(
            "a1b2c3.execute-api.eu-west-1.amazonaws.com:443",
            "/prod/orders/42"
        ));
        assert!(!read_that_acts(
            "acme.s3.us-east-1.amazonaws.com:443",
            "/q4.csv"
        ));
    }
}
