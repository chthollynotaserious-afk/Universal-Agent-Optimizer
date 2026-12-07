FROM mcr.microsoft.com/devcontainers/python:3.3.4-3.12-bookworm

USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ripgrep jq \
    && rm -rf /var/lib/apt/lists/*
