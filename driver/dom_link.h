/* SPDX-License-Identifier: GPL-2.0-only */
/*
 * dom_link: a byte stream from a driver to the web page Linux runs in.
 *
 * The page listens on a vsock port per service; a link is one connection.
 * Process context only. dom_link_send() and dom_link_recv() may each have
 * one caller at a time.
 */
#ifndef _LINUX_DOM_LINK_H
#define _LINUX_DOM_LINK_H

#include <linux/types.h>

struct dom_link;
struct socket;

/**
 * dom_link_connect() - connect to a service of the page
 * @port: the vsock port the service listens on
 *
 * Return: the link, or an ERR_PTR; -ENODEV if nothing listens there.
 */
struct dom_link *dom_link_connect(unsigned int port);

/** dom_link_close() - close a link; data already sent still arrives */
void dom_link_close(struct dom_link *link);

/**
 * dom_link_send() - send all of a buffer, waits for room if necessary
 *
 * Return: 0, or a negative error (-EPIPE if the page closed the link). After
 * an error a part of the buffer may have been sent.
 */
int dom_link_send(struct dom_link *link, const void *buf, size_t len);

/**
 * dom_link_recv() - receive what is there, waits for the first byte
 * @flags: MSG_DONTWAIT to get -EAGAIN instead of waiting
 *
 * Return: the number of bytes, 0 if the page closed the link, or an error.
 */
ssize_t dom_link_recv(struct dom_link *link, void *buf, size_t len, int flags);

/** dom_link_socket() - the socket below, for poll */
struct socket *dom_link_socket(struct dom_link *link);

#endif /* _LINUX_DOM_LINK_H */
