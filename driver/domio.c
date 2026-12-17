// SPDX-License-Identifier: GPL-2.0-only
/*
 * /dev/dom: windows in the web page Linux runs in.
 *
 * Every open() is a connection of its own to the page, which shows a window
 * for it, and release() ends it. In between the driver only passes bytes: the
 * lines of the protocol are the business of the program and of the page
 * (PROTOCOL.md). So read, write and poll act as on a stream socket.
 */

#include <linux/dom_link.h>
#include <linux/err.h>
#include <linux/fs.h>
#include <linux/init.h>
#include <linux/miscdevice.h>
#include <linux/net.h>
#include <linux/poll.h>
#include <linux/splice.h>
#include <linux/uio.h>

/* The page side listens here (page/domio.ts) */
#define DOMIO_PORT	7000

static int domio_open(struct inode *inode, struct file *file)
{
	struct dom_link *link = dom_link_connect(DOMIO_PORT);

	if (IS_ERR(link)) {
		/* A signal came first: open() is started again after it */
		return PTR_ERR(link) == -EINTR ? -ERESTARTSYS : PTR_ERR(link);
	}
	file->private_data = link;
	/* No file position, so reading and writing do not block each other */
	return stream_open(inode, file);
}

static int domio_release(struct inode *inode, struct file *file)
{
	dom_link_close(file->private_data);
	return 0;
}

static int domio_msg_flags(const struct kiocb *iocb)
{
	bool nonblock = (iocb->ki_filp->f_flags & O_NONBLOCK) || (iocb->ki_flags & IOCB_NOWAIT);

	return nonblock ? MSG_DONTWAIT : 0;
}

static ssize_t domio_read_iter(struct kiocb *iocb, struct iov_iter *to)
{
	struct msghdr msg = { .msg_iter = *to };
	ssize_t ret;

	if (!iov_iter_count(to))
		return 0;
	ret = sock_recvmsg(dom_link_socket(iocb->ki_filp->private_data), &msg,
			   domio_msg_flags(iocb));
	*to = msg.msg_iter;
	return ret;
}

static ssize_t domio_write_iter(struct kiocb *iocb, struct iov_iter *from)
{
	struct msghdr msg = {
		.msg_iter = *from,
		.msg_flags = domio_msg_flags(iocb),
	};
	ssize_t ret;

	/* Once the page closed the window: SIGPIPE and -EPIPE */
	ret = sock_sendmsg(dom_link_socket(iocb->ki_filp->private_data), &msg);
	*from = msg.msg_iter;
	return ret;
}

static __poll_t domio_poll(struct file *file, poll_table *wait)
{
	struct socket *sock = dom_link_socket(file->private_data);

	return sock->ops->poll(file, sock, wait);
}

static const struct file_operations domio_fops = {
	.owner		= THIS_MODULE,
	.open		= domio_open,
	.release	= domio_release,
	.read_iter	= domio_read_iter,
	.write_iter	= domio_write_iter,
	.splice_read	= copy_splice_read,
	.splice_write	= iter_file_splice_write,
	.poll		= domio_poll,
};

static struct miscdevice domio_device = {
	.minor	= MISC_DYNAMIC_MINOR,
	.name	= "dom",
	.fops	= &domio_fops,
	.mode	= 0660,
};
builtin_misc_device(domio_device);
