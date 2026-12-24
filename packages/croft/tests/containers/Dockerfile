# One "machine" of tests/containers/two-machines.test.ts: croft as it is packed, on Bun, with the extension files a
# lake needs already in the image, so that no run downloads one. Built from a folder that holds croft.tgz.
FROM oven/bun:1.3.14
WORKDIR /app
COPY croft.tgz ./
RUN echo '{"name":"app","private":true}' > package.json && bun add ./croft.tgz
RUN mkdir /tmp/fetch && cd /tmp/fetch && echo '{"timezone":"UTC","database":"warehouse.duckdb"}' > croft.json \
  && CROFT_EXTENSION_DIR=/ext bun /app/node_modules/@zabaca/croft/bin/croft.mjs fetch-extensions --all \
  && chmod -R a+rX /ext
