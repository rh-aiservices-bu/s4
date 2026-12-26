# Third-Party Notices

S4's own code, documentation and Helm chart are licensed under [Apache 2.0](LICENSE.md). Parts that come from others keep their own licenses.

## Source Code

The frontend started from the [PatternFly React seed](https://github.com/patternfly/patternfly-react-seed). Files that still contain code from it are covered by this notice:

```text
MIT License

Copyright (c) 2018 Red Hat

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Container Image

The image `quay.io/rh-aiservices-bu/s4` contains S4 together with other software. There is no single license for all of it:

| Component                                                                                | License                                                                                                                                           |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| S4                                                                                       | Apache 2.0                                                                                                                                        |
| Base image `icr.io/cpopen/ibm-ceph/rgw-standalone-rhel10` (Red Hat Universal Base Image) | [Red Hat UBI End User License Agreement](https://www.redhat.com/en/about/red-hat-end-user-license-agreements#UBI), as named in the image's labels |
| Ceph RGW                                                                                 | LGPL 2.1, LGPL 3.0 and others, as named in its package                                                                                            |
| Node.js                                                                                  | [MIT and others](https://github.com/nodejs/node/blob/main/LICENSE)                                                                                |
| npm packages                                                                             | As named in the `package.json` of each package                                                                                                    |

To list the license of every system package in the image:

```bash
podman run --rm --entrypoint rpm quay.io/rh-aiservices-bu/s4:latest -qa --qf '%{NAME}: %{LICENSE}\n'
```
