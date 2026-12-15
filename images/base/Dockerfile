FROM node:22-bookworm-slim

RUN apt-get update \
	&& apt-get install -y --no-install-recommends git ripgrep bash ca-certificates \
	&& rm -rf /var/lib/apt/lists/*
RUN npm i -g --ignore-scripts @earendil-works/pi-coding-agent@1.10.0

COPY vendor/pi-lead /opt/pi-lead
WORKDIR /workspace
