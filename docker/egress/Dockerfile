# Sgent egress proxy: the only way out of the sandbox network in Compose.
# Blocks the host, private networks, link-local / cloud metadata and CGNAT
# ranges; SGENT_EGRESS_MODE=strict also limits destinations to allowlist.txt.
FROM alpine:3.22
RUN apk add --no-cache squid
COPY squid.conf.tmpl allowlist.txt entrypoint.sh /etc/squid/sgent/
RUN chmod +x /etc/squid/sgent/entrypoint.sh
# Run as squid from the start: Squid then writes its logs to the container's
# stdout/stderr (it can't once it drops root) and never holds root.
USER squid
EXPOSE 3128
ENTRYPOINT ["/etc/squid/sgent/entrypoint.sh"]
