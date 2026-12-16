/**
 * Manually blocked client IPs, from the env var BLOCKED_IPS.
 *
 * BLOCKED_IPS is a comma-separated list of IPv4/IPv6 addresses and, for IPv4,
 * CIDR ranges (for example "192.0.2.0/24"). It is read and parsed once, when
 * the application starts; a change of the env var starts new instances.
 * The client IP is the one the flood control uses (services.FloodControl::clientIp).
 *
 * With no BLOCKED_IPS set, isBlocked() returns after one boolean check. With
 * entries, an exact address is one HashSet lookup; CIDR ranges are only
 * checked when at least one range is configured.
 */
component {

	public function init( any blockedIps = "", any floodControl = "" ) {
		// an explicit argument (also an empty one) wins over the env var
		var raw = StructKeyExists( arguments, "blockedIps" ) && IsSimpleValue( arguments.blockedIps )
			? arguments.blockedIps
			: ( server.system.environment.BLOCKED_IPS ?: "" );

		variables.floodControl = IsObject( arguments.floodControl ) ? arguments.floodControl : "";
		variables.exact        = CreateObject( "java", "java.util.HashSet" ).init();
		variables.ranges       = [];
		variables.invalid      = 0;

		for ( var item in ListToArray( IsSimpleValue( raw ) ? raw : "", "," ) ) {
			_add( Trim( item ) );
		}

		variables.active = !variables.exact.isEmpty() || ArrayLen( variables.ranges ) > 0;
	}

	public boolean function isActive() {
		return variables.active;
	}

	/**
	 * True when the client IP is in BLOCKED_IPS. When ip is omitted it is
	 * taken from this request (cgi).
	 */
	public boolean function isBlocked( string ip ) {
		if ( !variables.active ) {
			return false;
		}

		var srcIp = "";
		if ( StructKeyExists( arguments, "ip" ) ) {
			srcIp = Trim( arguments.ip );
		} else if ( IsObject( variables.floodControl ) ) {
			srcIp = variables.floodControl.clientIp();
		} else {
			srcIp = Trim( Len( Trim( cgi.http_x_forwarded_for ?: "" ) ) ? ListFirst( cgi.http_x_forwarded_for ) : ( cgi.remote_addr ?: "" ) );
		}
		if ( !Len( srcIp ) ) {
			return false;
		}

		var key = _normalize( srcIp );
		if ( variables.exact.contains( key ) ) {
			return true;
		}

		if ( ArrayLen( variables.ranges ) && Find( ".", key ) && !Find( ":", key ) ) {
			var value = _ipv4ToLong( key );
			if ( value >= 0 ) {
				for ( var range in variables.ranges ) {
					if ( BitAnd( value, range.mask ) == range.network ) {
						return true;
					}
				}
			}
		}

		return false;
	}

	public numeric function size() {
		return variables.exact.size() + ArrayLen( variables.ranges );
	}

	public numeric function invalidCount() {
		return variables.invalid;
	}

	private void function _add( required string item ) {
		if ( !Len( arguments.item ) ) {
			return;
		}

		var slash = Find( "/", arguments.item );
		if ( !slash ) {
			var key = _normalize( arguments.item );
			if ( _isIp( key ) ) {
				variables.exact.add( key );
			} else {
				variables.invalid++;
			}
			return;
		}

		var address = Trim( Left( arguments.item, slash - 1 ) );
		var bits    = Trim( Mid( arguments.item, slash + 1, Len( arguments.item ) ) );
		var value   = _ipv4ToLong( address );
		if ( value < 0 || !ReFind( "^[0-9]{1,2}$", bits ) || Val( bits ) > 32 ) {
			variables.invalid++;
			return;
		}

		var prefix  = Int( Val( bits ) );
		// 32 bit mask, as a signed int like BitAnd works with
		var mask    = prefix == 0 ? 0 : BitSHLN( -1, 32 - prefix );
		ArrayAppend( variables.ranges, { mask=mask, network=BitAnd( value, mask ) } );
	}

	private boolean function _isIp( required string value ) {
		if ( _ipv4ToLong( arguments.value ) >= 0 ) {
			return true;
		}
		// IPv6: hex groups and colons, optionally with an embedded IPv4 tail
		return Find( ":", arguments.value ) > 0 && ReFind( "^[0-9a-f:.]+$", arguments.value ) > 0;
	}

	private string function _normalize( required string value ) {
		var text = LCase( Trim( arguments.value ) );
		// an IPv6 address may arrive in brackets, or as an IPv4-mapped IPv6 address
		if ( Left( text, 1 ) == "[" && Right( text, 1 ) == "]" ) {
			text = Mid( text, 2, Len( text ) - 2 );
		}
		if ( Left( text, 7 ) == "::ffff:" && Find( ".", text ) ) {
			text = Mid( text, 8, Len( text ) );
		}

		return text;
	}

	/**
	 * IPv4 dotted quad as an unsigned value in a long, or -1 when it is not one.
	 */
	private numeric function _ipv4ToLong( required string value ) {
		if ( !ReFind( "^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$", arguments.value ) ) {
			return -1;
		}
		var result = 0;
		for ( var part in ListToArray( arguments.value, "." ) ) {
			if ( Val( part ) > 255 ) {
				return -1;
			}
			result = result * 256 + Val( part );
		}

		return result;
	}

}
