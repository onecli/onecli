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
//!   whatever its own code does on a `GET`.
//! - Salesforce: the Tooling API's `executeAnonymous` runs the Apex in its
//!   query string, and an Apex REST resource (`/services/apexrest/`) runs
//!   whatever its class does on a `GET`.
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
        "aws" | "aws-role" => names_an_action(query) || is_a_customers_api(&host),
        "salesforce" => segments(path).any(|s| {
            s.eq_ignore_ascii_case("executeAnonymous") || s.eq_ignore_ascii_case("apexrest")
        }),
        "vertex-ai" => segments(path).last().is_some_and(|s| s.contains(':')),
        _ => false,
    }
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

/// Whether an AWS host is an API a customer built on API Gateway:
/// `{api}.execute-api.{region}.amazonaws.com`, and through a VPC endpoint
/// `{name}.execute-api.{region}.vpce.amazonaws.com`. `host` is lower case.
///
/// AWS's endpoint rules also give the service a FIPS name
/// (`execute-api-fips`) and its hosts a dual-stack ending (`api.aws`), so
/// those read the same way. A host of AWS in China (`amazonaws.com.cn`) is
/// none of them: the gateway knows no AWS host there, and such a host is
/// any other host to it.
///
/// The service of an AWS host is the label before its region, so that is
/// where the service's name is looked for. Any other label a customer
/// names: a bucket can be called `execute-api`, with dots around it, and
/// its downloads are reads. S3 never puts a bucket's name right before the
/// region.
fn is_a_customers_api(host: &str) -> bool {
    const SERVICE: [&str; 2] = ["execute-api", "execute-api-fips"];
    const AFTER_THE_REGION: [&str; 3] = ["amazonaws.com", "api.aws", "vpce.amazonaws.com"];
    // Each label after the first: the first is the API's own name.
    host.match_indices('.').any(|(dot, _)| {
        let mut labels = host[dot + 1..].splitn(3, '.');
        matches!(
            (labels.next(), labels.next(), labels.next()),
            (Some(service), Some(region), Some(rest))
                if SERVICE.contains(&service)
                    && is_a_region(region)
                    && AFTER_THE_REGION.contains(&rest)
        )
    })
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

    #[test]
    fn an_aws_get_that_names_an_action_acts() {
        for (host, path) in [
            (
                "ec2.us-east-1.amazonaws.com",
                "/?Action=TerminateInstances&InstanceId.1=i-1&Version=2016-11-15",
            ),
            (
                "iam.amazonaws.com",
                "/?Version=2010-05-08&Action=DeleteUser&UserName=a",
            ),
            (
                "sts.us-east-1.amazonaws.com:443",
                "/?action=GetCallerIdentity",
            ),
            (
                "sqs.eu-west-1.amazonaws.com",
                "/123/queue?%41ction=DeleteQueue",
            ),
            ("EC2.us-east-1.amazonaws.com.", "/?Action=RunInstances"),
        ] {
            assert!(read_that_acts(host, path), "{host}{path}");
        }
    }

    #[test]
    fn a_get_to_a_customers_own_aws_api_acts() {
        for host in [
            "a1b2c3.execute-api.us-east-1.amazonaws.com",
            "A1B2C3.Execute-API.eu-west-1.amazonaws.com:443",
            "a1b2c3-vpce-0f1e.execute-api.us-east-1.vpce.amazonaws.com",
            // The FIPS name and the dual-stack ending AWS's endpoint rules
            // give the service.
            "a1b2c3.execute-api-fips.us-gov-west-1.amazonaws.com",
            "a1b2c3.execute-api.eu-west-1.api.aws",
            "a1b2c3.execute-api-fips.us-east-2.api.aws",
        ] {
            assert!(read_that_acts(host, "/prod/orders/42"), "{host}");
        }
        // The service that manages those APIs only reads on a `GET`.
        assert!(!read_that_acts(
            "apigateway.us-east-1.amazonaws.com",
            "/restapis/a1b2c3/stages"
        ));
    }

    /// A bucket's name is its owner's choice, dots and all. Whatever it
    /// says, its host is S3's, and a download from it reads.
    #[test]
    fn a_bucket_named_like_an_api_gateway_host_still_reads() {
        for host in [
            "execute-api.s3.us-east-1.amazonaws.com",
            "acme.execute-api.s3.us-east-1.amazonaws.com",
            "acme.execute-api.us-east-1.s3.us-east-1.amazonaws.com",
            "acme.execute-api.us-east-1.s3.amazonaws.com",
            "acme.execute-api.us-east-1.vpce.s3.us-east-1.amazonaws.com",
            // S3's older hosts, with no region or with it in the service's
            // own label.
            "acme.execute-api.s3.amazonaws.com",
            "acme.execute-api.s3-us-west-2.amazonaws.com",
            "acme.execute-api.s3-accelerate.amazonaws.com",
            // S3's dual-stack and FIPS hosts.
            "acme.execute-api.us-east-1.s3.dualstack.us-east-1.amazonaws.com",
            "acme.execute-api-fips.us-east-1.s3-fips.us-east-1.amazonaws.com",
            // A bucket whose whole name is the service's.
            "execute-api.us-east-1.s3.us-east-1.amazonaws.com",
        ] {
            assert!(!read_that_acts(host, "/q4.csv"), "{host}");
        }
    }

    #[test]
    fn an_aws_get_that_names_none_reads() {
        for (host, path) in [
            ("acme.s3.us-east-1.amazonaws.com", "/q4.csv"),
            ("acme.s3.us-east-1.amazonaws.com", "/?list-type=2&prefix=a"),
            ("s3.amazonaws.com", "/acme/q4.csv?versionId=3"),
            ("lambda.us-east-1.amazonaws.com", "/2015-03-31/functions"),
            // A parameter whose value, or whose name in part, says "Action".
            ("acme.s3.us-east-1.amazonaws.com", "/a?prefix=Action"),
            ("acme.s3.us-east-1.amazonaws.com", "/a?ActionLog=1"),
        ] {
            assert!(!read_that_acts(host, path), "{host}{path}");
        }
    }

    #[test]
    fn salesforce_apex_acts_and_its_records_read() {
        const HOST: &str = "acme.my.salesforce.com";
        for path in [
            "/services/data/v66.0/tooling/executeAnonymous/?anonymousBody=System.debug(1)%3B",
            "/services/data/v66.0/tooling/executeanonymous?anonymousBody=x",
            "/services/data/v66.0/tooling/execute%41nonymous",
            "/services/apexrest/Orders/42",
        ] {
            assert!(read_that_acts(HOST, path), "{path}");
        }
        for path in [
            "/services/data/v66.0/sobjects/Account/describe",
            "/services/data/v66.0/query?q=SELECT+Id+FROM+Account",
            // The words in a query's text are not a path.
            "/services/data/v66.0/query?q=executeAnonymous",
        ] {
            assert!(!read_that_acts(HOST, path), "{path}");
        }
    }

    #[test]
    fn a_vertex_ai_custom_method_acts_and_a_plain_get_reads() {
        const HOST: &str = "us-central1-aiplatform.googleapis.com";
        assert!(read_that_acts(
            HOST,
            "/v1/projects/p/locations/l/datasets/d/datasetVersions/7:restore"
        ));
        assert!(read_that_acts(
            HOST,
            "/v1/projects/p/locations/l/models/m%3Arestore"
        ));
        for path in [
            "/v1/projects/p/locations/l/models",
            "/v1/projects/p/locations/l/models/m?view=FULL",
            // A colon in the query is not a method.
            "/v1/projects/p/locations/l/models?filter=labels.a:b",
        ] {
            assert!(!read_that_acts(HOST, path), "{path}");
        }
    }

    #[test]
    fn a_get_anywhere_else_reads() {
        for (host, path) in [
            ("api.github.com", "/repos/acme/web?Action=DeleteRepo"),
            ("api.example.com", "/tooling/executeAnonymous"),
            ("httpbin.org", "/anything/a:restore"),
        ] {
            assert!(!read_that_acts(host, path), "{host}{path}");
        }
    }
}
