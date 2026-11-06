# Run with: nu --no-config-file tests/to-curl.nu
use std/assert
use ../tools.nu to-curl

# Replace only the network boundary; real Bash still parses the generated command.
def bash-args [command: string] {
    let result = (^bash --noprofile --norc -c ('curl() { printf "%s\0" "$@"; }; ' + $command) | complete)
    assert equal $result.exit_code 0
    assert equal $result.stderr ""
    $result.stdout | split row (char nul) | drop
}

let url = "https://example.invalid/api"
assert equal (bash-args (to-curl $url)) ["--request" "GET" "--url" $url]
print "PASS: GET without body or headers"

let query = ({q: "copper & zinc", size: 10} | url build-query)
let query_url = $"($url)?($query)"
assert equal (bash-args (to-curl $query_url)) ["--request" "GET" "--url" $query_url]
print "PASS: GET with encoded query parameters"

let headers = {Accept: "application/json", Authorization: "Bearer example-token"}
assert equal (bash-args (to-curl $url -H $headers)) [
    "--request" "GET" "--url" $url
    "--header" "Accept: application/json"
    "--header" "Authorization: Bearer example-token"
]
print "PASS: GET with custom headers"

let bodies = [
    {index: "news_vector_v2", query: {size: 10, query: {match: {title: "copper"}}}}
    {text: "O'Reilly's \"copper\"; $HOME $(printf oops) `printf oops` \\ \n\t", unicode: "\u{94dc}\u{4ef7}", values: [true false null 42 1.5]}
    {}
    [1 "two" null]
    "@payload.json"
    false
    0
    ""
]
for body in $bodies {
    let args = (bash-args (to-curl $url --method POST --headers $headers --json $body))
    assert equal ($args | take 11) [
        "--request" "POST" "--url" $url
        "--header" "Accept: application/json"
        "--header" "Authorization: Bearer example-token"
        "--header" "Content-Type: application/json"
        "--data-raw"
    ]
    assert equal ($args | length) 12
    assert equal ($args | last | from json) $body
}
print "PASS: JSON POST with headers and eight body variants"

let args = (bash-args (to-curl $url -X patch -H {'cOnTeNt-TyPe': "application/merge-patch+json"} --json {title: "copper"}))
assert equal ($args | take 7) [
    "--request" "PATCH" "--url" $url
    "--header" "cOnTeNt-TyPe: application/merge-patch+json"
    "--data-raw"
]
assert equal ($args | length) 8
assert equal ($args | last | from json) {title: "copper"}
print "PASS: explicit Content-Type is preserved without duplication"

let special = "a'b $HOME & $(printf oops) `printf oops` \"quote\" \\"
let special_url = $"($url)/($special)"
assert equal (bash-args (to-curl $special_url -H {'X-Example': $special})) [
    "--request" "GET" "--url" $special_url "--header" $"X-Example: ($special)"
]
print "PASS: Bash quoting in URL and headers"

assert equal (bash-args (to-curl $url -X DELETE)) ["--request" "DELETE" "--url" $url]
assert equal (bash-args (to-curl $url --json null)) ["--request" "GET" "--url" $url]
let get_body = (bash-args (to-curl $url --json {q: "copper"}))
assert equal ($get_body | take 2) ["--request" "GET"]
assert equal ($get_body | last | from json) {q: "copper"}
print "PASS: method is independent of body; null means no body"

let invalid_header = (try { to-curl $url -H {'X-Count': 3}; "" } catch {|err| $err.msg })
assert ($invalid_header | str contains "must have a string value")
print "PASS: invalid header values are rejected"
