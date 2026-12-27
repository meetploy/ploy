#!/usr/bin/perl
# Usage: handler-listen.pl <public address> <internal address> <workerd> [args...]
#
# Runs workerd so that a stopping handler refuses new requests and calls.
#
# On SIGTERM workerd closes a port at once if nothing runs on it. A port with a
# running request stays open until that request ends: it still accepts
# connections, but never reads them. A caller then waits for a handler that will
# not answer, and cannot tell whether its work was started. A refused connection
# tells it that nothing was, so it can go to the next handler. This holds for the
# broker's calls and for the requests that the proxy sends.
#
# This script opens both ports and then becomes workerd, which gets every signal
# itself and stops as it does without this script. A child process closes the
# ports for good once workerd has stopped accepting. It must not do so earlier:
# workerd ends with an error when a port that it accepts on is closed.
#
# To see that moment, workerd also gets a socket that nobody uses. Nothing ever
# runs on it, so workerd always closes it as soon as it stops.
#
# Without the child, the ports would stay open until workerd ends, busy or not.
# So the handler does not start if there is none, and the child never gives up
# while workerd runs.
#
# The ports accept a moment before workerd can serve, because workerd takes no
# socket that does not listen yet. A connection made then waits and is answered
# once workerd runs. If workerd does not start, the connection is dropped.
use strict;
use warnings;
use Fcntl qw(F_SETFD);
use Socket qw(:DEFAULT IN6ADDR_ANY IPPROTO_IPV6 IPV6_V6ONLY pack_sockaddr_in6);

use constant POLL_SECONDS => 0.005;
use constant WARN_SECONDS => 60;
use constant BACKLOG      => 4096;

sub listen_on {
	my ($address) = @_;
	my ( $host, $port ) = $address =~ /^(\*|[\d.]+):(\d+)$/
		or die "invalid address: $address\n";
	my $any = $host eq '*';
	socket( my $socket, $any ? PF_INET6 : PF_INET, SOCK_STREAM, 0 )
		or die "socket for $address: $!\n";
	setsockopt( $socket, SOL_SOCKET, SO_REUSEADDR, 1 ) or die "$address: $!\n";
	if ($any) {
		setsockopt( $socket, IPPROTO_IPV6, IPV6_V6ONLY, 0 )
			or die "$address: $!\n";
	}
	bind( $socket,
		$any
		? pack_sockaddr_in6( $port, IN6ADDR_ANY )
		: pack_sockaddr_in( $port, inet_aton($host) ) )
		or die "bind $address: $!\n";
	listen( $socket, BACKLOG ) or die "listen $address: $!\n";
	fcntl( $socket, F_SETFD, 0 ) or die "$address: $!\n";
	return $socket;
}

# A local socket with a random name that only the kernel knows, not a file.
sub listen_for_stop {
	socket( my $socket, PF_UNIX, SOCK_STREAM, 0 ) or die "stop socket: $!\n";
	bind( $socket, pack( 'S', AF_UNIX ) ) or die "stop socket: $!\n";
	listen( $socket, 1 ) or die "stop socket: $!\n";
	fcntl( $socket, F_SETFD, 0 ) or die "stop socket: $!\n";
	return $socket;
}

# workerd accepts on a copy of a socket it is given, and leaves the original
# open. It closes its copy when it stops accepting.
sub find_copy {
	my ( $pid, $original, $link ) = @_;
	opendir( my $directory, "/proc/$pid/fd" ) or return undef;
	for my $fd ( grep { /^\d+$/ && $_ != $original } readdir $directory ) {
		my $path = "/proc/$pid/fd/$fd";
		return $path if ( readlink($path) // '' ) eq $link;
	}
	return undef;
}

# Returns once workerd has closed its copy of the socket, or has ended.
sub wait_for_stop {
	my ( $pid, $original ) = @_;
	my $link    = readlink("/proc/$pid/fd/$original") // return;
	my $started = time;
	my ( $copy, $warned );
	while ( -d "/proc/$pid" ) {
		if ( !defined $copy || ( readlink($copy) // '' ) ne $link ) {
			my $found = find_copy( $pid, $original, $link );
			return if defined $copy && !defined $found;
			$copy = $found;
		}
		if ( !defined $copy && !$warned && time - $started > WARN_SECONDS ) {
			warn "handler-listen: workerd does not use its stop socket yet\n";
			$warned = 1;
		}
		select( undef, undef, undef, POLL_SECONDS );
	}
}

die "Usage: handler-listen.pl <public address> <internal address> <workerd> [args...]\n"
	if @ARGV < 3;
my ( $public_address, $internal_address, @command ) = @ARGV;
my $public   = listen_on($public_address);
my $internal = listen_on($internal_address);
my $stop     = listen_for_stop();

my $workerd = $$;
my $child   = fork // die "handler-listen: fork: $!\n";
if ( $child == 0 ) {
	$SIG{$_} = 'IGNORE' for qw(TERM INT HUP);
	wait_for_stop( $workerd, fileno($stop) );
	shutdown( $_, 2 ) for $public, $internal;
	exit 0;
}

exec { $command[0] } @command,
	'--socket-fd', 'http=' . fileno($public),
	'--socket-fd', 'internal=' . fileno($internal),
	'--socket-fd', 'stop=' . fileno($stop)
	or die "exec $command[0]: $!\n";
