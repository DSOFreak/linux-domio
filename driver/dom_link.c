// SPDX-License-Identifier: GPL-2.0-only
/*
 * dom_link: byte streams to the web page Linux runs in, on AF_VSOCK.
 *
 * The page is the vsock host (CID 2). See linux/dom_link.h for the interface.
 */

#include <linux/dom_link.h>
#include <linux/err.h>
#include <linux/net.h>
#include <linux/slab.h>
#include <linux/uio.h>
#include <linux/vm_sockets.h>
#include <net/net_namespace.h>
#include <net/sock.h>

struct dom_link {
	struct socket *sock;
};

struct dom_link *dom_link_connect(unsigned int port)
{
	struct sockaddr_vm addr = {
		.svm_family = AF_VSOCK,
		.svm_cid = VMADDR_CID_HOST,
		.svm_port = port,
	};
	struct dom_link *link;
	int err;

	link = kzalloc(sizeof(*link), GFP_KERNEL);
	if (!link)
		return ERR_PTR(-ENOMEM);

	err = sock_create_kern(&init_net, AF_VSOCK, SOCK_STREAM, 0, &link->sock);
	if (err)
		goto err_free;

	err = kernel_connect(link->sock, (struct sockaddr_unsized *)&addr, sizeof(addr), 0);
	if (err)
		goto err_release;
	return link;

err_release:
	sock_release(link->sock);
	/* Nothing listens: the page answers with a reset */
	if (err == -ECONNRESET || err == -ECONNREFUSED)
		err = -ENODEV;
err_free:
	kfree(link);
	return ERR_PTR(err);
}
EXPORT_SYMBOL_GPL(dom_link_connect);

void dom_link_close(struct dom_link *link)
{
	sock_release(link->sock);
	kfree(link);
}
EXPORT_SYMBOL_GPL(dom_link_close);

int dom_link_send(struct dom_link *link, const void *buf, size_t len)
{
	struct kvec vec = { .iov_base = (void *)buf, .iov_len = len };
	struct msghdr msg = { .msg_flags = MSG_NOSIGNAL };
	int sent;

	iov_iter_kvec(&msg.msg_iter, ITER_SOURCE, &vec, 1, len);
	while (msg_data_left(&msg)) {
		sent = sock_sendmsg(link->sock, &msg);
		if (sent < 0)
			return sent;
	}
	return 0;
}
EXPORT_SYMBOL_GPL(dom_link_send);

ssize_t dom_link_recv(struct dom_link *link, void *buf, size_t len, int flags)
{
	struct kvec vec = { .iov_base = buf, .iov_len = len };
	struct msghdr msg = {};

	return kernel_recvmsg(link->sock, &msg, &vec, 1, len, flags);
}
EXPORT_SYMBOL_GPL(dom_link_recv);

struct socket *dom_link_socket(struct dom_link *link)
{
	return link->sock;
}
EXPORT_SYMBOL_GPL(dom_link_socket);
